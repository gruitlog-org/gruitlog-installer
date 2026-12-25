// The brewery's notifications (gruitlog-backend src/notify): what is due, on
// the phones that asked for it. They need a clock, and a free Cloudflare
// account has only 5: so they go along with the installer's own scheduled
// task. In the morning, not in the quiet hours. The backend remembers whom it
// told today, so a second tick in the same hour sends nothing twice, and one
// that failed is made up for.
import type { Env } from './env';
import { DEFAULT_TIME_ZONE, localTime } from './auto-update-rules';
import { INSTALLER_KEY_SECRET, loadState, unsealValue } from './state';

const HOUR = 8;
// A few phones per request; the rest at the next tick.
const REQUESTS = 15;

export async function morningNotify(env: Env, now = new Date()): Promise<number> {
  if (!env.BACKEND) return 0;
  const state = await loadState(env);
  if (!state.installed || !state.secrets || state.autoUpdate?.running || localTime(now, state.autoUpdate?.timeZone ?? DEFAULT_TIME_ZONE).hour !== HOUR) return 0;
  const key = (JSON.parse(await unsealValue(env, state, state.secrets)) as Record<string, string>)[INSTALLER_KEY_SECRET];
  if (!key) return 0;
  let sent = 0;
  for (let i = 0; i < REQUESTS; i++) {
    const res = await env.BACKEND.fetch('https://gruitlog-backend/internal/notify', { method: 'POST', headers: { 'X-Installer-Key': key } });
    // An older backend has no notifications.
    if (res.status === 404) return 0;
    if (!res.ok) throw new Error(`backend answered ${res.status}`);
    const body = await res.json<{ sent: number; left: number }>();
    sent += body.sent;
    if (!body.left) break;
  }
  if (sent) console.log('gruitlog-installer: notifications sent', sent);
  return sent;
}
