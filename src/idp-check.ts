// Tests the login provider's client before anything is installed, using an
// error that tells a right client from a wrong one without anyone logging in:
// the token endpoint with a made-up code says "invalid_grant" (bad code,
// accepted client) when the id and secret are right.
//
// Only unambiguous refusals block saving (invalid_client,
// unauthorized_client, invalid_scope); an outage or an unexpected answer
// is a note, because providers differ. What can't be tested this way:
// whether the callback URL is registered.
import type { Messages } from './i18n';

export interface ClientCheck {
  name: string;
  ok: boolean;
  blocking: boolean;
  message: string;
}

interface Input {
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

const REFUSALS = new Set(['invalid_client', 'unauthorized_client', 'invalid_scope']);

async function post(url: string, params: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> | null }> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(params).toString(),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch {
    return { status: 0, body: null };
  }
}

const describe = (body: Record<string, unknown> | null) => (body?.error_description ? `${body.error} - ${body.error_description}` : String(body?.error ?? ''));

function unexpected(t: Messages, name: string, what: string, r: { status: number; body: Record<string, unknown> | null }): ClientCheck {
  const detail = r.status === 0 ? t.checks.noConnection : `HTTP ${r.status}${r.body?.error ? `, ${describe(r.body)}` : ''}`;
  return { name, ok: false, blocking: false, message: t.checks.unchecked(what, detail) };
}

export async function checkClient(input: Input, t: Messages): Promise<ClientCheck> {
  const token = await post(input.tokenEndpoint, {
    grant_type: 'authorization_code',
    code: 'gruitlog-installer-check',
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  const code = String(token.body?.error ?? '');
  if (code === 'invalid_grant') return { name: 'browser-client', ok: true, blocking: false, message: t.checks.browserOk };
  if (REFUSALS.has(code)) return { name: 'browser-client', ok: false, blocking: true, message: t.checks.browserRefused(describe(token.body)) };
  return unexpected(t, 'browser-client', t.checks.browserClient, token);
}
