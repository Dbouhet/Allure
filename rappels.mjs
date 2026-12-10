// Allure : envoi des rappels par notification (lancé par GitHub Actions toutes les 30 min)
import webpush from 'web-push';
import { createClient } from '@supabase/supabase-js';

// Rappels : heure locale de l'utilisateur, envoyés une seule fois par jour, et seulement si utile
export const REMINDERS = [
  { k: 'midi', h: 14, m: 0, title: 'Et ce déjeuner ?', body: "Tu n'as rien noté ce midi. 30 secondes pour l'ajouter ?", hash: '#jour',
    need: (S, today) => !((S.log?.[today]?.items) || []).some((i) => i.meal === 'dej') },
  { k: 'soir', h: 21, m: 0, title: 'Ton dîner', body: "Le dîner n'est pas encore noté. On le fait avant de l'oublier ?", hash: '#jour',
    need: (S, today) => !((S.log?.[today]?.items) || []).some((i) => i.meal === 'din') },
  { k: 'pesee', h: 8, m: 0, dow: 1, title: 'Pesée du lundi', body: 'À jeun, après les toilettes : note ton poids de la semaine.', hash: '#progres',
    need: (S, today) => !(S.weights || []).some((w) => w.date === today) },
  { k: 'bilan', h: 19, m: 0, dow: 0, title: 'Bilan de la semaine', body: 'Ta semaine est bouclée : regarde ta moyenne et ton classement.', hash: '#progres',
    need: () => true },
];
const WINDOW_MIN = 90; // tolérance si GitHub lance la tâche en retard

export function localNow(tz, now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(now).map((x) => [x.type, x.value]));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { today: `${p.year}-${p.month}-${p.day}`, minutes: (+p.hour) * 60 + (+p.minute), dow };
}

export function dueReminders(sub, state, now = new Date()) {
  let tz = sub.tz || 'Europe/Paris';
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { tz = 'Europe/Paris'; }
  const { today, minutes, dow } = localNow(tz, now);
  const prefs = sub.prefs || {}, sent = sub.last_sent || {};
  return REMINDERS.filter((r) => {
    if (!prefs[r.k]) return false;
    if (r.dow != null && r.dow !== dow) return false;
    const start = r.h * 60 + r.m;
    if (minutes < start || minutes >= start + WINDOW_MIN) return false;
    if (sent[r.k] === today) return false;
    return state ? r.need(state, today) : r.k === 'bilan';
  }).map((r) => ({ ...r, today }));
}

async function main() {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = process.env;
  const APP_URL = (process.env.APP_URL || '').replace(/\/?$/, '/');
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.error('Secrets manquants : SUPABASE_URL, SUPABASE_SECRET_KEY, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY'); process.exit(1);
  }
  webpush.setVapidDetails('mailto:' + (process.env.CONTACT_EMAIL || 'contact@example.com'), VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const sb = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

  const { data: subs, error } = await sb.from('allure_push').select('*');
  if (error) throw error;
  if (!subs.length) { console.log('Aucun abonnement.'); return; }
  const ids = [...new Set(subs.map((s) => s.user_id))];
  const { data: states, error: e2 } = await sb.from('allure_state').select('user_id,data').in('user_id', ids);
  if (e2) throw e2;
  const byUser = Object.fromEntries((states || []).map((r) => [r.user_id, r.data]));

  let sent = 0, removed = 0;
  for (const sub of subs) {
    const due = dueReminders(sub, byUser[sub.user_id]);
    if (!due.length) continue;
    const last = { ...(sub.last_sent || {}) };
    let gone = false;
    for (const r of due) {
      try {
        await webpush.sendNotification(sub.sub, JSON.stringify({ title: r.title, body: r.body, url: APP_URL + r.hash }), { TTL: 3600 });
        last[r.k] = r.today; sent++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { gone = true; break; }
        console.error('Envoi impossible', e.statusCode || '', e.body || e.message);
      }
    }
    if (gone) { await sb.from('allure_push').delete().eq('endpoint', sub.endpoint); removed++; }
    else await sb.from('allure_push').update({ last_sent: last }).eq('endpoint', sub.endpoint);
  }
  console.log(`Rappels envoyés : ${sent} · abonnements expirés supprimés : ${removed}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
