// Entering a login provider of one's own ("Geavanceerd"): the form is
// validated and the provider tested live before anything is kept. gruitlog only
// signs people in in the browser, so one client is enough.
import { checkClient, type ClientCheck } from './idp-check';
import type { Env } from './env';
import type { Messages } from './i18n';
import { withoutTrailingSlashes } from './oidc';
import { publicUrl, sealValue, unsealValue, type InstallerState, type LoginSettings } from './state';

type Fields = Record<string, unknown>;

export function providerIdentity(b: Fields) {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return { issuer: withoutTrailingSlashes(text(b.issuer)), clientId: text(b.clientId) };
}

// Whether other settings mean other (issuer, sub) values for everyone: another
// issuer, or another client (some providers give each client its own subs).
export const changesIdentity = (a: { issuer: string; clientId: string }, b: { issuer: string; clientId: string }) => a.issuer !== b.issuer || a.clientId !== b.clientId;

// `current`: the settings whose secret may be kept when the field is left
// empty (same issuer and client only).
export async function readLoginProvider(
  env: Env,
  state: InstallerState,
  b: Fields,
  current: LoginSettings | undefined,
  t: Messages
): Promise<{ ok: true; login: LoginSettings; checks: ClientCheck[] } | { ok: false; status: number; error: string; checks?: ClientCheck[] }> {
  const refuse = (error: string, checks?: ClientCheck[]) => ({ ok: false as const, status: 400, error, checks });
  const { issuer, clientId } = providerIdentity(b);
  const clientSecret = typeof b.clientSecret === 'string' ? b.clientSecret.trim() : '';
  // Google rejects the platform's default `offline_access` scope.
  const isGoogle = issuer === 'https://accounts.google.com';
  const scopes = (typeof b.scopes === 'string' && b.scopes.trim().replace(/\s+/g, ' ')) || (isGoogle ? 'openid profile email' : undefined);
  if (scopes && !scopes.split(' ').includes('openid')) return refuse(t.change.scopesOpenid);
  const keepSecret = !clientSecret && current?.issuer === issuer && current.clientId === clientId ? current.clientSecret : undefined;
  if (!/^https:\/\/[^/]+/.test(issuer)) return refuse(t.change.issuerHttps);
  if (!clientId) return refuse(t.change.noClientId);
  if (!clientSecret && !keepSecret) return refuse(t.change.noClientSecret);
  const res = await fetch(`${issuer}/.well-known/openid-configuration`).catch(() => null);
  const doc = res?.ok ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null;
  if (!doc || typeof doc.authorization_endpoint !== 'string') return refuse(t.change.noDiscovery(`${issuer}/.well-known/openid-configuration`));
  const checks =
    typeof doc.token_endpoint === 'string'
      ? [
          await checkClient(
            {
              tokenEndpoint: doc.token_endpoint,
              clientId,
              clientSecret: clientSecret || (await unsealValue(env, state, keepSecret!)),
              redirectUri: `${publicUrl(state) ?? issuer}/callback`,
            },
            t
          ),
        ]
      : [];
  const refused = checks.filter((c) => c.blocking);
  if (refused.length) return refuse(refused.map((c) => c.message).join(' '), checks);
  return {
    ok: true,
    checks,
    login: {
      issuer,
      clientId,
      clientSecret: clientSecret ? await sealValue(env, state, clientSecret) : keepSecret!,
      authorizationEndpoint: doc.authorization_endpoint,
      ...(scopes ? { scopes } : {}),
    },
  };
}
