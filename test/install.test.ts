// End-to-end: the setup page's API driving a full install against the fake
// Cloudflare API and the fake release (built from the real
// descriptors) — what gets created, how every binding and secret ends up,
// idempotency, resuming, and that secrets never leak.
import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newSessionCookie } from '../src/auth';
import { withPresentNames } from '../src/state';
import { installFakes, NEXT_MIGRATION, NEXT_VERSION, OTHER_ACCOUNT_TOKEN, PUBLIC_URL, SELF_UPDATE_VERSION, SUBDOMAIN, TOKEN, type Fakes } from './fakes';

const ICON = '/icons/admin-180.png';
const CLIENT_SECRET = 'idp-client-secret-value-xyz';
let fakes: Fakes;
let cookie = '';
const bodies: string[] = [];

beforeEach(async () => {
  // Fresh installer state per test.
  for (const key of (await env.INSTALLER_STATE.list()).keys) await env.INSTALLER_STATE.delete(key.name);
  fakes = await installFakes();
  cookie = '';
  bodies.length = 0;
});

afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, body?: unknown, withCookie = true, opts: { origin?: string; headers?: Record<string, string> } = {}) {
  const res = await SELF.fetch(`${opts.origin ?? 'https://installer.test'}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(withCookie && cookie ? { Cookie: cookie } : {}), ...opts.headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('Set-Cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

// A session on the installer's own address, as signing in with an account,
// the handoff or the recovery code gives one (those are bootstrap.test.ts's).
async function signIn() {
  cookie = (await newSessionCookie(env as never)).cookie.split(';')[0];
}

async function configure(opts: { remember?: boolean } = {}) {
  await signIn();
  expect((await call('POST', '/api/cloudflare', { token: TOKEN, remember: opts.remember ?? true })).status).toBe(200);
  expect((await call('POST', '/api/login-provider', { issuer: 'https://login.test/', clientId: 'gruitlog-client', clientSecret: CLIENT_SECRET })).status).toBe(200);
  expect((await call('POST', '/api/admins', { emails: 'Bert@Scouts.test, *@leiding.test' })).status).toBe(200);
  const release = await call('POST', '/api/release', { version: '0.1.1' });
  expect(release.status, JSON.stringify(release.body)).toBe(200);
  return release.body;
}

// Runs every step the way the page does (retrying 'retry' outcomes).
async function runAll(opts: { origin?: string; headers?: Record<string, string> } = {}) {
  const status = (await call('GET', '/api/status', undefined, true, opts)).body;
  const perStep: Record<string, number> = {};
  for (const step of status.steps) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const before = fakes.fetchCalls();
      const r = await call('POST', '/api/step', { id: step.id }, true, opts);
      perStep[step.id] = Math.max(perStep[step.id] ?? 0, fakes.fetchCalls() - before);
      if (r.body.status === 'done') break;
      if (r.body.status === 'failed') return { failed: step.id, detail: r.body.detail, perStep };
    }
  }
  return { failed: null, perStep };
}

// Secret bindings that are actually sensitive. Admin addresses, the issuer
// URL and client id are stored as Worker secrets too, but the admin sees them
// on the page — they're not secret to them.
const NOT_SENSITIVE = new Set(['INSTANCE_ADMIN_EMAILS', 'DEFAULT_IDP_ISSUER_URL', 'DEFAULT_IDP_CLIENT_ID']);
function sensitiveSecrets(): string[] {
  return [...fakes.cf.scripts.values()].flatMap((s) => s.metadata.bindings.filter((b: any) => b.type === 'secret_text' && !NOT_SENSITIVE.has(b.name)).map((b: any) => b.text));
}

const bindingsOf = (name: string) => fakes.cf.scripts.get(name)!.metadata.bindings as any[];
const binding = (name: string, binding: string) => bindingsOf(name).find((b) => b.name === binding);

describe('setup page access', () => {
  it('serves the page, and the API only with a session', async () => {
    const page = await SELF.fetch('https://installer.test/');
    expect(page.status).toBe(200);
    expect(page.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    // The footer shows which release the installer itself is (proof of a self-update).
    expect(await page.clone().text()).toContain('data-installer-version');
    expect((await call('GET', '/api/status', undefined, false)).status).toBe(401);
    expect((await call('POST', '/api/login', { recoveryCode: 'fout' })).status).toBe(401);
    await signIn();
    expect(cookie).toMatch(/^gruitlog_installer=/);
    expect((await call('GET', '/api/status')).status).toBe(200);
    await call('POST', '/api/logout', {});
    expect((await call('GET', '/api/status')).status).toBe(401);
  });

  it("serves the platform's logo and fonts itself, and the page uses only those", async () => {
    for (const [path, type] of [
      ['/assets/gruitlog.png', 'image/png'],
      ['/assets/icon.png', 'image/png'],
      ['/assets/geist.woff2', 'font/woff2'],
      ['/assets/montserrat-700.woff2', 'font/woff2'],
    ]) {
      const res = await SELF.fetch(`https://installer.test${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('Content-Type')).toBe(type);
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(3_000);
    }
    const page = await SELF.fetch('https://installer.test/');
    const html = await page.text();
    expect(html).toContain('src="assets/gruitlog.png"');
    expect(html).toContain('<link rel="icon" type="image/png" href="assets/icon.png">');
    // Relative paths only: the same page is served at / and, behind gruitlog, at /installer/.
    expect(html).not.toMatch(/["'(]\/(api|assets)\//);
    expect(html).toContain('<span>gruitlog</span>');
    expect(page.headers.get('Content-Security-Policy')).toContain("font-src 'self'");
    expect(html).not.toMatch(/https?:\/\/(fonts\.|cdn|unpkg)/);
  });

  it('locks out after 10 wrong recovery codes', async () => {
    for (let i = 0; i < 10; i++) expect((await call('POST', '/api/login', { recoveryCode: `fout-${i}` })).status).toBe(401);
    expect((await call('POST', '/api/login', { recoveryCode: 'ABCD-EFGH-JKLM-NPQR-STUV' })).status).toBe(429);
  });

  it('rejects a forged or expired session cookie', async () => {
    await signIn();
    const [, value] = cookie.split('=');
    const [id, expires, sig] = value.split('.');
    cookie = `gruitlog_installer=${id}.${Number(expires) + 9999}.${sig}`;
    expect((await call('GET', '/api/status')).status).toBe(401);
    cookie = `gruitlog_installer=${id}.${Math.floor(Date.now() / 1000) - 10}.${sig}`;
    expect((await call('GET', '/api/status')).status).toBe(401);
  });
});

describe('configuration', () => {
  it("registers the account's workers.dev subdomain when a brand-new account has none", async () => {
    fakes.cf.subdomain = null;
    await signIn();
    const first = await call('POST', '/api/cloudflare', { token: TOKEN });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ needsSubdomain: true, suggestion: 'scouts-elewijt' });
    expect((await call('POST', '/api/cloudflare', { token: TOKEN, subdomain: 'Geen Geldige!' })).status).toBe(400);
    const taken = await call('POST', '/api/cloudflare', { token: TOKEN, subdomain: 'taken' });
    expect(taken.status).toBe(400);
    expect(taken.body.error).toMatch(/not available/);
    const done = await call('POST', '/api/cloudflare', { token: TOKEN, subdomain: 'scouts-elewijt' });
    expect(done.status).toBe(200);
    expect(done.body.address.publicUrl).toBe('https://gruitlog-bff.scouts-elewijt.workers.dev');
    expect(fakes.cf.subdomain).toBe('scouts-elewijt');
  });

  it('shows the callback URL to register once the account is known', async () => {
    await signIn();
    const status = (await call('POST', '/api/cloudflare', { token: TOKEN })).body;
    expect(status.address).toEqual({ publicUrl: PUBLIC_URL, callbackUrl: `${PUBLIC_URL}/callback`, logoutUrl: PUBLIC_URL, customDomain: null, workersDevUrl: PUBLIC_URL });
    expect(status.cloudflare).toMatchObject({ accountName: 'Scouts Elewijt', subdomain: 'scouts', tokenAvailable: true });
  });

  it('tests the client with the provider before saving, and explains a refusal', async () => {
    await signIn();
    await call('POST', '/api/cloudflare', { token: TOKEN });
    const save = (body: Record<string, unknown>) => call('POST', '/api/login-provider', body);
    for (const wrong of [{ clientId: 'bestaat-niet', clientSecret: 'x' }, { clientId: 'gruitlog-client', clientSecret: 'fout-secret' }]) {
      const refused = await save({ issuer: 'https://login.test', ...wrong });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatch(/weigert.*client ID en secret/);
    }
    // Nothing was saved by any refused attempt.
    expect((await call('GET', '/api/status')).body.login).toBeNull();
    const good = await save({ issuer: 'https://accounts.google.com', clientId: 'web-client.apps.googleusercontent.com', clientSecret: 'web-secret-value-456' });
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    expect(good.body.checks.map((c: any) => c.ok)).toEqual([true]);
  });

  it("saves anyway (with a note) when the provider can't be reached for the test", async () => {
    await signIn();
    await call('POST', '/api/cloudflare', { token: TOKEN });
    fakes.providerBroken.value = true;
    const r = await call('POST', '/api/login-provider', { issuer: 'https://login.test', clientId: 'gruitlog-client', clientSecret: CLIENT_SECRET });
    expect(r.status).toBe(200);
    expect(r.body.checks.some((c: any) => !c.ok && /niet controleren/.test(c.message))).toBe(true);
    expect(r.body.login).toBeTruthy();
  });

  it('keeps using the stored secret for the test when the field is left empty', async () => {
    await configure();
    const r = await call('POST', '/api/login-provider', { issuer: 'https://login.test', clientId: 'gruitlog-client' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it('refuses a login provider without discovery, or not on https', async () => {
    await signIn();
    expect((await call('POST', '/api/login-provider', { issuer: 'http://login.test', clientId: 'x', clientSecret: 'y' })).status).toBe(400);
    fakes.unreachable.add('gone.test');
    const gone = await call('POST', '/api/login-provider', { issuer: 'https://gone.test', clientId: 'x', clientSecret: 'y' });
    expect(gone.status).toBe(400);
    expect(gone.body.error).toContain('https://gone.test/.well-known/openid-configuration');
  });

  it('validates admin addresses', async () => {
    await signIn();
    expect((await call('POST', '/api/admins', { emails: 'geen-adres' })).status).toBe(400);
    expect((await call('POST', '/api/admins', { emails: '' })).status).toBe(400);
  });

  it('only offers releases this installer understands', async () => {
    await signIn();
    const r = await call('GET', '/api/releases');
    expect(r.body.releases.map((x: any) => x.version)).toEqual(['0.1.1']);
    expect((await call('POST', '/api/release', { version: '0.1.0' })).status).toBe(400);
  });

  it('refuses to run steps before everything is configured', async () => {
    await signIn();
    const r = await call('POST', '/api/steps/secrets', {});
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Cloudflare-token/);
  });
});

describe('fresh install', () => {
  it('creates the databases and storage, applies the schema, and installs the three Workers in dependency order', async () => {
    await configure();
    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();

    expect([...fakes.cf.d1.values()].map((d) => d.name).sort()).toEqual(['gruitlog-backend']);
    for (const db of fakes.cf.d1.values()) expect(db.queries.join('\n')).toContain('CREATE TABLE IF NOT EXISTS');
    expect([...fakes.cf.kv.values()]).toEqual(['gruitlog-bff-SESSIONS']);
    const order = [...fakes.cf.scripts].sort((a, b) => a[1].order - b[1].order).map(([n]) => n);
    expect(order).toEqual(['gruitlog-frontends', 'gruitlog-backend', 'gruitlog-bff']);

    const status = (await call('GET', '/api/status')).body;
    expect(status.installed.version).toBe('0.1.1');
    expect(status.steps.every((s: any) => s.status === 'done')).toBe(true);
  });

  it('wires every binding to the resources it created', async () => {
    await configure();
    await runAll();
    const d1 = Object.fromEntries([...fakes.cf.d1].map(([id, d]) => [d.name, id]));
    expect(binding('gruitlog-backend', 'DB')).toEqual({ type: 'd1', name: 'DB', id: d1['gruitlog-backend'] });
    expect(binding('gruitlog-bff', 'SESSIONS')).toMatchObject({ type: 'kv_namespace', namespace_id: [...fakes.cf.kv.keys()][0] });
    expect(binding('gruitlog-bff', 'BACKEND')).toEqual({ type: 'service', name: 'BACKEND', service: 'gruitlog-backend' });
    expect(binding('gruitlog-bff', 'LOGIN_RATE_LIMITER')).toMatchObject({ type: 'ratelimit', simple: { limit: 5, period: 60 } });
    expect(binding('gruitlog-bff', 'FRONTENDS')).toEqual({ type: 'service', name: 'FRONTENDS', service: 'gruitlog-frontends' });
    expect(binding('gruitlog-frontends', 'ASSETS')).toEqual({ type: 'assets', name: 'ASSETS' });
  });

  it('sets vars from the address and login provider, with the right binding types', async () => {
    await configure();
    await runAll();
    expect(binding('gruitlog-backend', 'PUBLIC_BASE_URL')).toEqual({ type: 'plain_text', name: 'PUBLIC_BASE_URL', text: PUBLIC_URL });
    expect(binding('gruitlog-bff', 'FRONTEND_URL')).toEqual({ type: 'plain_text', name: 'FRONTEND_URL', text: PUBLIC_URL });
    expect(binding('gruitlog-bff', 'SESSION_TTL')).toEqual({ type: 'json', name: 'SESSION_TTL', json: 604800 });
    expect(binding('gruitlog-backend', 'DEFAULT_IDP_ISSUER_URL')).toMatchObject({ type: 'secret_text', text: 'https://login.test' });
    expect(binding('gruitlog-backend', 'DEFAULT_IDP_CLIENT_SECRET')).toMatchObject({ type: 'secret_text', text: CLIENT_SECRET });
    expect(binding('gruitlog-backend', 'INSTANCE_ADMIN_EMAILS')).toMatchObject({ type: 'secret_text', text: 'bert@scouts.test, *@leiding.test' });
    // An own instance: its first org only.
    expect(binding('gruitlog-backend', 'ORG_CREATION')).toEqual({ type: 'plain_text', name: 'ORG_CREATION', text: 'single' });
    expect(binding('gruitlog-bff', 'SOURCE_URL').text).toBe('https://github.com/gruitlog-org/gruitlog-releases/releases/tag/v0.1.1');
    // Never: dev-only settings, or optional ones nobody gave.
    const all = [...fakes.cf.scripts.values()].flatMap((s) => s.metadata.bindings.map((b: any) => b.name));
    for (const absent of ['BACKEND_LOCAL_URL', 'FRONTENDS_LOCAL_URL', 'DEFAULT_IDP_SCOPES', 'DEMO_INSTALL_URL']) expect(all).not.toContain(absent);
  });

  it('generates the secrets itself, and gives backend and bff the same login provider', async () => {
    await configure();
    await runAll();
    expect(binding('gruitlog-bff', 'BFF_INTERNAL_KEY')).toEqual({ type: 'secret_text', name: 'BFF_INTERNAL_KEY', text: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(binding('gruitlog-backend', 'BFF_INTERNAL_KEY')).toBeUndefined();
    for (const name of ['DEFAULT_IDP_ISSUER_URL', 'DEFAULT_IDP_CLIENT_ID', 'DEFAULT_IDP_CLIENT_SECRET']) expect(binding('gruitlog-bff', name)).toEqual(binding('gruitlog-backend', name));
    for (const [, s] of fakes.cf.scripts) for (const b of s.metadata.bindings) if (b.type === 'secret_text') expect(b.text, b.name).toBeTruthy();
  });

  it('gives only the bff a workers.dev address', async () => {
    await configure();
    await runAll();
    expect(Object.fromEntries(fakes.cf.workersDev)).toEqual({
      'gruitlog-frontends': false,
      'gruitlog-backend': false,
      'gruitlog-bff': true,
    });
  });

  it('uploads every asset and deploys the frontends with the completion token', async () => {
    await configure();
    await runAll();
    expect([...fakes.cf.assets].sort()).toEqual(['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'd'.repeat(32)]);
    const assets = fakes.cf.scripts.get('gruitlog-frontends')!.metadata.assets;
    expect(fakes.cf.consumedJwts.has(assets.jwt)).toBe(true);
  });

  it('uploads the module code as ES modules', async () => {
    await configure();
    await runAll();
    const backend = fakes.cf.scripts.get('gruitlog-backend')!;
    expect(backend.metadata.main_module).toBe('index.js');
    expect(backend.modules['index.js'].type).toBe('application/javascript+module');
    expect(backend.modules['index.js'].text).toContain('gruitlog-backend (test stub)');
  });

  it('stays well within the Free plan limit of 50 subrequests in every step', async () => {
    await configure();
    const run = await runAll();
    const worst = Math.max(...Object.values(run.perStep));
    expect(worst, JSON.stringify(run.perStep)).toBeLessThanOrEqual(10);
  });
});

describe('login provider options', () => {
  it('Google: scopes without offline_access by default', async () => {
    await signIn();
    await call('POST', '/api/cloudflare', { token: TOKEN });
    const saved = await call('POST', '/api/login-provider', { issuer: 'https://accounts.google.com', clientId: 'web-client.apps.googleusercontent.com', clientSecret: 'web-secret-value-456' });
    expect(saved.body.login).toMatchObject({ scopes: 'openid profile email', clientId: 'web-client.apps.googleusercontent.com' });
    await call('POST', '/api/admins', { emails: 'bert@scouts.test' });
    await call('POST', '/api/release', { version: '0.1.1' });
    expect((await runAll()).failed).toBeNull();
    expect(binding('gruitlog-bff', 'DEFAULT_IDP_SCOPES')).toMatchObject({ type: 'secret_text', text: 'openid profile email' });
    expect(bodies.join('\n')).not.toContain('web-secret-value-456');
  });

  it('other providers keep the default scopes, unless given', async () => {
    await configure();
    await runAll();
    expect(binding('gruitlog-bff', 'DEFAULT_IDP_SCOPES')).toBeUndefined();
  });

  it('refuses scopes without openid', async () => {
    await signIn();
    expect((await call('POST', '/api/login-provider', { issuer: 'https://login.test', clientId: 'x', clientSecret: 'y', scopes: 'profile email' })).status).toBe(400);
  });

  it('choosing another version before the install completed runs every step again, keeping resources and secrets', async () => {
    await configure();
    fakes.cf.failOnce(/^POST \/accounts\/acc-1\/workers\/scripts\/gruitlog-bff\/subdomain$/);
    await runAll();
    const key = binding('gruitlog-bff', 'BFF_INTERNAL_KEY').text;
    const d1 = fakes.cf.d1.size;
    // Same version: nothing is reset.
    let status = (await call('POST', '/api/release', { version: '0.1.1' })).body;
    expect(status.steps.filter((s: any) => s.status === 'done').length).toBeGreaterThan(5);
    // Pretend another version was chosen before: every step is pending again.
    const state = await env.INSTALLER_STATE.get<any>('state', 'json');
    state.release.version = '0.1.0-old';
    await env.INSTALLER_STATE.put('state', JSON.stringify(state));
    status = (await call('POST', '/api/release', { version: '0.1.1' })).body;
    expect(status.steps.every((s: any) => s.status === 'todo')).toBe(true);
    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();
    expect(binding('gruitlog-bff', 'BFF_INTERNAL_KEY').text).toBe(key);
    expect(fakes.cf.d1.size).toBe(d1);
  });

  it("a setting that's no longer set leaves the Worker too - Cloudflare keeps secrets an upload doesn't mention", async () => {
    await configure();
    await call('POST', '/api/login-provider', { issuer: 'https://login.test', clientId: 'gruitlog-client', scopes: 'openid profile email' });
    expect((await runAll()).failed).toBeNull();
    expect(binding('gruitlog-bff', 'DEFAULT_IDP_SCOPES').text).toBe('openid profile email');
    // Someone sets a secret by hand (wrangler secret put).
    const bffScript = fakes.cf.scripts.get('gruitlog-bff')!;
    bffScript.metadata.bindings.push({ type: 'secret_text', name: 'SET_BY_HAND', text: 'a-value' });
    // Back to the default scopes: nothing to send any more…
    expect((await call('POST', '/api/login-provider', { issuer: 'https://login.test', clientId: 'gruitlog-client', scopes: '' })).status).toBe(200);
    expect((await runAll()).failed).toBeNull();
    // …so it's removed, not left behind for the Worker to keep using.
    expect(binding('gruitlog-bff', 'DEFAULT_IDP_SCOPES')).toBeUndefined();
    expect(fakes.cf.secretDeletes).toContainEqual({ script: 'gruitlog-bff', name: 'DEFAULT_IDP_SCOPES' });
    // A secret set by hand is never touched.
    expect(binding('gruitlog-bff', 'SET_BY_HAND')).toEqual({ type: 'secret_text', name: 'SET_BY_HAND', text: 'a-value' });
    // What's still set stays, and an upload with nothing stale removes nothing.
    expect(binding('gruitlog-bff', 'DEFAULT_IDP_CLIENT_SECRET').text).toBe(CLIENT_SECRET);
    const deletes = fakes.cf.secretDeletes.length;
    expect((await call('POST', '/api/step', { id: 'worker:gruitlog-bff' })).body.status).toBe('done');
    expect(fakes.cf.secretDeletes.length).toBe(deletes);
  });

  it('installed: new scopes for the same client re-deploy backend and bff; another client is refused', async () => {
    await configure();
    await runAll();
    const saved = await call('POST', '/api/login-provider', { issuer: 'https://login.test', clientId: 'gruitlog-client', scopes: 'openid profile email' });
    expect(saved.status).toBe(200);
    expect(saved.body.steps.filter((s: any) => s.status !== 'done').map((s: any) => s.id)).toEqual(['worker:gruitlog-backend', 'worker:gruitlog-bff', 'verify']);
    expect((await runAll()).failed).toBeNull();
    expect(binding('gruitlog-bff', 'DEFAULT_IDP_SCOPES').text).toBe('openid profile email');
    // Another issuer or client: nobody's (issuer, sub) would match any more.
    for (const other of [{ issuer: 'https://accounts.google.com', clientId: 'web-client.apps.googleusercontent.com', clientSecret: 'web-secret-value-456' }, { issuer: 'https://login.test', clientId: 'arc_instance', clientSecret: 'instance-client-secret-value-xyz' }]) {
      const refused = await call('POST', '/api/login-provider', other);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/herkent gruitlog niemand/);
    }
    expect((await call('GET', '/api/status')).body.login.clientId).toBe('gruitlog-client');
  });
});

describe('own domain (Workers Custom Domain on the bff, no Cloudflare for SaaS)', () => {
  const DOMAIN = 'gruitlog.scouts-elewijt.be';

  it('deploys with the domain as its address and attaches it to the bff', async () => {
    await signIn();
    await call('POST', '/api/cloudflare', { token: TOKEN });
    const saved = await call('POST', '/api/address', { customDomain: DOMAIN });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.address).toEqual({ publicUrl: `https://${DOMAIN}`, callbackUrl: `https://${DOMAIN}/callback`, logoutUrl: `https://${DOMAIN}`, customDomain: DOMAIN, workersDevUrl: PUBLIC_URL });
    await call('POST', '/api/login-provider', { issuer: 'https://login.test', clientId: 'gruitlog-client', clientSecret: CLIENT_SECRET });
    await call('POST', '/api/admins', { emails: 'bert@scouts.test' });
    await call('POST', '/api/release', { version: '0.1.1' });
    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();
    expect(binding('gruitlog-bff', 'FRONTEND_URL').text).toBe(`https://${DOMAIN}`);
    expect(binding('gruitlog-backend', 'PUBLIC_BASE_URL').text).toBe(`https://${DOMAIN}`);
    expect(Object.fromEntries(fakes.cf.domains)).toEqual({ [DOMAIN]: 'gruitlog-bff' });
    const status = (await call('GET', '/api/status')).body;
    expect(status.probeUrl).toBe(`https://${DOMAIN}${ICON}`);
  });

  it('shows the error when the domain is not in a zone of this account', async () => {
    await configure();
    await call('POST', '/api/address', { customDomain: 'gruitlog.elders.example' });
    const run = await runAll();
    expect(run.failed).toBe('worker:gruitlog-bff');
    expect(run.detail).toMatch(/zone/i);
  });

  it('validates the hostname', async () => {
    await signIn();
    await call('POST', '/api/cloudflare', { token: TOKEN });
    for (const bad of ['https://gruitlog.scouts-elewijt.be', 'geen domein', 'gruitlog.scouts-elewijt.be/pad']) {
      expect((await call('POST', '/api/address', { customDomain: bad })).status, bad).toBe(400);
    }
  });

  it('changing the address after install re-deploys backend and bff with the new address', async () => {
    await configure();
    await runAll();
    const saved = await call('POST', '/api/address', { customDomain: DOMAIN });
    expect(saved.body.steps.filter((s: any) => s.status !== 'done').map((s: any) => s.id)).toEqual(['worker:gruitlog-backend', 'worker:gruitlog-bff', 'verify']);
    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();
    expect(binding('gruitlog-bff', 'FRONTEND_URL').text).toBe(`https://${DOMAIN}`);
    // Back to workers.dev only.
    await call('POST', '/api/address', { customDomain: '' });
    await runAll();
    expect(binding('gruitlog-bff', 'FRONTEND_URL').text).toBe(PUBLIC_URL);
  });
});

describe('resilience', () => {
  it('is idempotent: running every step again creates nothing new', async () => {
    await configure();
    await runAll();
    const d1 = fakes.cf.d1.size;
    const kv = fakes.cf.kv.size;
    const status = (await call('GET', '/api/status')).body;
    for (const step of status.steps) {
      const r = await call('POST', `/api/steps/${encodeURIComponent(step.id)}`, {});
      expect(r.body.status, `${step.id}: ${r.body.detail}`).toBe('done');
    }
    expect([fakes.cf.d1.size, fakes.cf.kv.size]).toEqual([d1, kv]);
  });

  it('keeps the generated secrets when steps run again (they must never change)', async () => {
    await configure();
    await runAll();
    const before = binding('gruitlog-bff', 'BFF_INTERNAL_KEY').text;
    await call('POST', '/api/steps/secrets', {});
    await call('POST', '/api/steps/worker%3Agruitlog-bff', {});
    expect(binding('gruitlog-bff', 'BFF_INTERNAL_KEY').text).toBe(before);
  });

  it('reports a failed step and simply continues on the next run', async () => {
    await configure();
    fakes.cf.failOnce(/^PUT \/accounts\/acc-1\/workers\/scripts\/gruitlog-backend$/, 'Workers API is druk');
    const first = await runAll();
    expect(first.failed).toBe('worker:gruitlog-backend');
    expect(first.detail).toContain('Workers API is druk');
    const status = (await call('GET', '/api/status')).body;
    expect(status.steps.find((s: any) => s.id === 'worker:gruitlog-backend')).toMatchObject({ status: 'failed' });
    const second = await runAll();
    expect(second.failed).toBeNull();
    expect((await call('GET', '/api/status')).body.installed.version).toBe('0.1.1');
  });

  // Cloudflare 100312 "Completion token has already been consumed": the
  // frontends were uploaded, something after it in the step failed, and the
  // page continues from that step only.
  it('frontends step run again after its upload went through: a new completion token, not the used one', async () => {
    await configure();
    fakes.cf.failOnce(/^POST \/accounts\/acc-1\/workers\/scripts\/gruitlog-frontends\/subdomain$/, 'Workers API is druk');
    const first = await runAll();
    expect(first.failed).toBe('worker:gruitlog-frontends');
    const again = await call('POST', '/api/step', { id: 'worker:gruitlog-frontends' });
    expect(again.body.status, again.body.detail).toBe('done');
    expect(fakes.cf.consumedJwts.size).toBe(2);
    // And again after a full install.
    expect((await call('POST', '/api/step', { id: 'worker:gruitlog-frontends' })).body.status).toBe('done');
  });

  it('a completion token used without the installer knowing (the answer got lost): renewed on 100312', async () => {
    await configure();
    await runAll();
    const status = (await call('GET', '/api/status')).body;
    // The state as an installer before this fix left it: token kept, not marked used.
    const state = await env.INSTALLER_STATE.get<any>('state', 'json');
    delete state.assets.used;
    await env.INSTALLER_STATE.put('state', JSON.stringify(state));
    expect(status.steps.find((s: any) => s.id === 'worker:gruitlog-frontends').status).toBe('done');
    const again = await call('POST', '/api/step', { id: 'worker:gruitlog-frontends' });
    expect(again.body.status, again.body.detail).toBe('done');
  });

  it('files gone from Cloudflare meanwhile: the upload steps run again on the next try', async () => {
    await configure();
    await runAll();
    fakes.cf.assets.delete('c'.repeat(32));
    const again = await call('POST', '/api/step', { id: 'worker:gruitlog-frontends' });
    expect(again.body).toMatchObject({ status: 'failed' });
    expect(again.body.detail).toMatch(/upload/i);
    const status = (await call('GET', '/api/status')).body;
    expect(status.steps.filter((s: any) => s.id.startsWith('assets:')).every((s: any) => s.status === 'todo')).toBe(true);
    const rerun = await runAll();
    expect(rerun.failed, rerun.detail).toBeNull();
    expect(fakes.cf.assets.has('c'.repeat(32))).toBe(true);
  });

  it('adopts a database that already exists with the same name instead of failing', async () => {
    await configure();
    fakes.cf.d1.set('d1-existing', { name: 'gruitlog-backend', queries: [], params: [] });
    const run = await runAll();
    expect(run.failed).toBeNull();
    expect(binding('gruitlog-backend', 'DB').id).toBe('d1-existing');
  });

  it("verifies through the Cloudflare API - never by fetching its own workers.dev address (Cloudflare blocks that, error 1042)", async () => {
    await configure();
    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();
    expect(fakes.publicUrlFetches()).toBe(0);
    const status = (await call('GET', '/api/status')).body;
    expect(status.steps.find((s: any) => s.id === 'verify').detail).toMatch(/3 Workers/);
    // The browser does the live check: it loads one real asset through the bff.
    expect(status.probeUrl).toBe(`${PUBLIC_URL}${ICON}`);
    const page = await SELF.fetch('https://installer.test/', { headers: { Cookie: cookie } });
    expect(page.headers.get('Content-Security-Policy')).toContain(`img-src 'self' ${PUBLIC_URL}`);
  });

  it('verify fails when the public address is off or the database has no migrations recorded', async () => {
    await configure();
    await runAll();
    fakes.cf.workersDev.set('gruitlog-bff', false);
    const off = await call('POST', '/api/steps/verify', {});
    expect(off.body).toMatchObject({ status: 'failed' });
    expect(off.body.detail).toMatch(/workers\.dev/);
    fakes.cf.workersDev.set('gruitlog-bff', true);
    const backend = [...fakes.cf.d1.values()].find((d) => d.name === 'gruitlog-backend')!;
    backend.queries = [];
    const empty = await call('POST', '/api/steps/verify', {});
    expect(empty.body).toMatchObject({ status: 'failed' });
    expect(empty.body.detail).toMatch(/migraties/);
  });

  it('refuses a release file that does not match its checksum', async () => {
    await configure();
    fakes.releases.tampered.add('gruitlog-backend.json');
    const run = await runAll();
    expect(run.failed).toBe('secrets');
    expect(run.detail).toMatch(/controlesom/);
    expect(fakes.cf.scripts.size).toBe(0);
  });

  it('refuses a token for another account once something is installed', async () => {
    await configure();
    await runAll();
    const r = await call('POST', '/api/cloudflare', { token: OTHER_ACCOUNT_TOKEN });
    expect(r.status).toBe(409);
  });
});

describe('secrets', () => {
  it('never returns the token, the client secret or a generated secret from the API', async () => {
    await configure();
    await runAll();
    const generated = sensitiveSecrets();
    const all = bodies.join('\n');
    for (const value of [TOKEN, CLIENT_SECRET, ...generated.filter((v: string) => v.length > 20)]) expect(all).not.toContain(value);
  });

  it('stores nothing sensitive in KV in plain text', async () => {
    await configure();
    await runAll();
    const generated = sensitiveSecrets();
    const stored: string[] = [];
    for (const key of (await env.INSTALLER_STATE.list()).keys) stored.push((await env.INSTALLER_STATE.get(key.name)) ?? '');
    const all = stored.join('\n');
    for (const value of [TOKEN, CLIENT_SECRET, ...generated.filter((v: string) => v.length > 20)]) expect(all).not.toContain(value);
  });

  it('without "onthouden", keeps the token only for the session - a new session must paste it again', async () => {
    await configure({ remember: false });
    await call('POST', '/api/steps/secrets', {});
    await call('POST', '/api/logout', {});
    await signIn();
    expect((await call('GET', '/api/status')).body.cloudflare.tokenAvailable).toBe(false);
    const r = await call('POST', '/api/steps/d1%3Agruitlog-backend', {});
    expect(r.status).toBe(409);
    expect(r.body.needsToken).toBe(true);
  });
});

describe('updates', () => {
  it('updates an installation to a newer version: only the new migration runs, secrets and data stay', async () => {
    await configure();
    expect((await runAll()).failed).toBeNull();
    const key = binding('gruitlog-bff', 'BFF_INTERNAL_KEY').text;
    const backendDb = [...fakes.cf.d1.values()].find((d) => d.name === 'gruitlog-backend')!;
    const schemaRuns = () => backendDb.queries.filter((q) => q.includes('CREATE TABLE IF NOT EXISTS d1_migrations')).length;
    expect(schemaRuns()).toBe(1);

    expect((await call('POST', '/api/release', { version: '0.1.1' })).status).toBe(409); // not newer
    fakes.releases.offerUpdate = true;
    const list = (await call('GET', '/api/releases')).body;
    expect(list.installed).toBe('0.1.1');
    expect(list.releases.map((r: any) => r.version)).toEqual([NEXT_VERSION, '0.1.1']);
    // Fresh from the index, never Cloudflare's cache: a release published minutes ago shows.
    expect(fakes.releases.indexCacheModes.length).toBeGreaterThan(0);
    expect(fakes.releases.indexCacheModes.every((m) => m === 'no-store')).toBe(true);
    const chosen = await call('POST', '/api/release', { version: NEXT_VERSION });
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    expect(chosen.body.steps.every((s: any) => s.status === 'todo')).toBe(true);
    expect(chosen.body.installed.version).toBe('0.1.1'); // until the update completes

    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();
    expect((await call('GET', '/api/status')).body.installed.version).toBe(NEXT_VERSION);
    // The console footer shows the installed release.
    expect(binding('gruitlog-bff', 'GRUITLOG_VERSION')?.text).toBe(NEXT_VERSION);
    // The new migration ran exactly once, with its record; schema.sql never ran again
    // (it would have marked the migration applied without running it).
    expect(backendDb.queries.filter((q) => q.includes(NEXT_MIGRATION.sql))).toHaveLength(1);
    expect(backendDb.queries.find((q) => q.includes(NEXT_MIGRATION.sql))).toContain(`INSERT OR IGNORE INTO d1_migrations (name) VALUES ('${NEXT_MIGRATION.name}')`);
    expect(schemaRuns()).toBe(1);
    expect(binding('gruitlog-bff', 'BFF_INTERNAL_KEY').text).toBe(key);
    expect(fakes.cf.d1.size).toBe(1);
    // Running the schema step again applies nothing.
    const again = await call('POST', `/api/steps/${encodeURIComponent('schema:gruitlog-backend')}`, {});
    expect(again.body.detail).toBe('al bijgewerkt');
  });
});

describe('an installation from when gruitlog was called Radjow', () => {
  const names = () => [[...fakes.cf.scripts.keys()].sort(), [...fakes.cf.d1.values()].map((d) => d.name), [...fakes.cf.kv.values()].sort()];
  const stored = async () => (await env.INSTALLER_STATE.get('state', 'json')) as any;
  const before = (s: string) => s.replace(/^(\w+:)?gruitlog-/, '$1radjow-');
  const keys = (all: object) => Object.fromEntries(Object.entries(all).map(([k, v]) => [before(k), v]));
  // The state as an installer from then left it.
  async function asLeftThen() {
    const { behindGruitlog, instanceName, ...state } = await stored();
    expect(instanceName).toBe('radjow');
    if (behindGruitlog) state.behindRadjow = behindGruitlog;
    state.steps = keys(state.steps);
    state.resources = { ...state.resources, d1: keys(state.resources.d1), kv: keys(state.resources.kv) };
    for (const x of [...state.release.blueprint.workers, ...state.release.blueprint.databases]) x.name = before(x.name);
    state.release.blueprint.kv = state.release.blueprint.kv.map(before);
    await env.INSTALLER_STATE.put('state', JSON.stringify(state));
  }

  it.each([false, true])('is updated in place: the same Workers, database, storage and secrets (planned by an older installer: %s)', async (planned) => {
    await env.INSTALLER_STATE.put('state', JSON.stringify({ v: 1, salt: btoa('0123456789abcdef'), resources: { d1: {}, kv: {} }, steps: {} }));
    await fakes.releases.oldNames('0.1.1');
    await configure();
    expect((await runAll()).failed).toBeNull();
    const was = names();
    expect(was).toEqual([['radjow-backend', 'radjow-bff', 'radjow-frontends'], ['radjow-backend'], ['radjow-bff-SESSIONS']]);
    const resources = (await stored()).resources;
    const key = binding('radjow-bff', 'BFF_INTERNAL_KEY').text;
    const kv = binding('radjow-bff', 'SESSIONS');
    if (!planned) await asLeftThen();
    fakes.releases.offerUpdate = true;
    expect((await call('POST', '/api/release', { version: NEXT_VERSION })).status).toBe(200);
    if (planned) await asLeftThen();
    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();
    expect(names()).toEqual(was);
    expect((await stored()).resources).toEqual(resources);
    expect((await call('GET', '/api/status')).body.installed.version).toBe(NEXT_VERSION);
    expect(binding('radjow-bff', 'BFF_INTERNAL_KEY').text).toBe(key);
    expect(binding('radjow-bff', 'SESSIONS')).toEqual(kv);
    expect(binding('radjow-bff', 'BACKEND').service).toBe('radjow-backend');
    expect(binding('radjow-backend', 'ORG_CREATION').text).toBe('single');
    expect(binding('radjow-bff', 'GIT_COMMIT_SHA').text).toMatch(/^[0-9a-f]{40}$/);
    const db = [...fakes.cf.d1.values()][0];
    expect(db.queries.filter((q) => q.includes(NEXT_MIGRATION.sql))).toHaveLength(1);
    // The names on the account, not the installer's own.
    const step = (await call('GET', '/api/status')).body.steps.find((s: any) => s.id === 'worker:gruitlog-bff');
    expect(step.title).toContain('radjow-bff');
  });

  it('what an installer from then knew is all kept, under the present names', () => {
    const release = { blueprint: { workers: [{ name: 'radjow-bff', file: 'radjow-bff.json' }], databases: [{ name: 'radjow-backend' }], kv: ['radjow-bff:SESSIONS'] } };
    const old = { v: 1, salt: 's', installerScript: 'radjow-installer', behindRadjow: { script: 'radjow-installer', keptOpen: true }, steps: { secrets: { status: 'done' }, 'd1:radjow-backend': { status: 'done' }, 'worker:radjow-bff': { status: 'done' } }, resources: { d1: { 'radjow-backend': 'id1' }, kv: { 'radjow-bff:SESSIONS': 'id2' }, ratelimitNamespaceId: '1007' }, release };
    const now = withPresentNames(structuredClone(old) as any) as any;
    expect(now).toMatchObject({
      instanceName: 'radjow', installerScript: 'radjow-installer', behindGruitlog: { script: 'radjow-installer', keptOpen: true },
      resources: { d1: { 'gruitlog-backend': 'id1' }, kv: { 'gruitlog-bff:SESSIONS': 'id2' }, ratelimitNamespaceId: '1007' },
      release: { blueprint: { workers: [{ name: 'gruitlog-bff', file: 'radjow-bff.json' }], databases: [{ name: 'gruitlog-backend' }], kv: ['gruitlog-bff:SESSIONS'] } },
    });
    expect(Object.keys(now.steps)).toEqual(['secrets', 'd1:gruitlog-backend', 'worker:gruitlog-bff']);
    expect(withPresentNames(structuredClone(now))).toEqual(now);
    expect(withPresentNames({ ...structuredClone(old), instanceName: 'gentlemarmot' } as any).instanceName).toBe('gentlemarmot');
  });

  it('a new installation has nothing called radjow: not on Cloudflare, not on the page, not in its state', async () => {
    await configure();
    const run = await runAll();
    expect(run.failed, run.detail).toBeNull();
    expect(names()).toEqual([['gruitlog-backend', 'gruitlog-bff', 'gruitlog-frontends'], ['gruitlog-backend'], ['gruitlog-bff-SESSIONS']]);
    expect(JSON.stringify([(await call('GET', '/api/status')).body.steps, await stored()])).not.toMatch(/radjow/i);
    expect([...fakes.cf.scripts.values()].map((s) => JSON.stringify(s.metadata)).join('\n')).not.toMatch(/radjow/i);
    expect(await (await SELF.fetch('https://installer.test/')).text()).not.toMatch(/radjow/i);
  });
});

describe("behind gruitlog (the installer's own address)", () => {
  const DIRECT = `https://my-installer.${SUBDOMAIN}.workers.dev`;
  // What the bff sends: the path without /installer, the shared key, the identity.
  const viaGruitlog = (key: string, email = 'bert@scouts.test') => ({ headers: { 'X-Installer-Key': key, 'X-User-Email': email } });
  const installerKey = () => binding('gruitlog-bff', 'INSTALLER_INTERNAL_KEY')?.text as string;

  // 0.1.1's bff can't forward /installer/*; the update to NEXT_VERSION's can.
  async function installAndUpdate() {
    await configure();
    expect((await runAll()).failed).toBeNull();
    // The installer itself (under a name of the admin's choice), on its own address.
    fakes.cf.kv.set('kv-my-installer', 'gruitlog-installer-INSTALLER_STATE');
    fakes.cf.scripts.set('my-installer', { metadata: { bindings: [{ type: 'kv_namespace', name: 'INSTALLER_STATE', namespace_id: 'kv-my-installer' }] }, modules: {}, order: 0 });
    fakes.cf.workersDev.set('my-installer', true);
    fakes.releases.offerUpdate = true;
    await call('POST', '/api/release', { version: NEXT_VERSION }, true, { origin: DIRECT });
    expect((await runAll({ origin: DIRECT })).failed).toBeNull();
  }

  it("isn't linked while the bff can't forward the installer - nothing to close then", async () => {
    await configure();
    expect((await runAll()).failed).toBeNull();
    expect(binding('gruitlog-bff', 'INSTALLER')).toBeUndefined();
    expect((await call('GET', '/api/status')).body.behindGruitlog).toBeNull();
    const p = await call('GET', '/api/public-access', undefined, true, { origin: DIRECT });
    expect(p.body).toMatchObject({ linked: false, shouldClose: false });
    const r = await call('POST', '/api/public-access/close', {}, true, { origin: DIRECT });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/nog niet gekoppeld/);
  });

  it('links itself when the bff is deployed: a service binding to this installer (named from its own address) and the shared key', async () => {
    await installAndUpdate();
    expect(binding('gruitlog-bff', 'INSTALLER')).toEqual({ type: 'service', name: 'INSTALLER', service: 'my-installer' });
    expect(installerKey()).toMatch(/^[0-9a-f]{64}$/);
    expect(binding('gruitlog-bff', 'INSTALLER_INTERNAL_KEY').type).toBe('secret_text');
    expect((await call('GET', '/api/status', undefined, true, { origin: DIRECT })).body.behindGruitlog).toEqual({ installerUrl: `${PUBLIC_URL}/installer/`, publicAccessRemoved: false, keptOpen: false });
    // The key is never shown, and later bff deploys (e.g. a new address) keep the link.
    expect(bodies.join('\n')).not.toContain(installerKey());
    const key = installerKey();
    await call('POST', '/api/address', { customDomain: 'gruitlog.scouts-elewijt.be' });
    expect((await runAll()).failed).toBeNull();
    expect(binding('gruitlog-bff', 'INSTALLER').service).toBe('my-installer');
    expect(installerKey()).toBe(key);
  });

  it('lets admins in through gruitlog - and nobody else', async () => {
    await installAndUpdate();
    const key = installerKey();
    const ok = await call('GET', '/api/status', undefined, false, viaGruitlog(key));
    expect(ok.status).toBe(200);
    expect(ok.body.access).toEqual({ via: 'gruitlog', email: 'bert@scouts.test' });
    expect((await call('GET', '/api/status', undefined, false, viaGruitlog(key, 'Iemand@Leiding.test'))).status).toBe(200); // *@leiding.test
    const stranger = await call('GET', '/api/status', undefined, false, viaGruitlog(key, 'stranger@elders.test'));
    expect(stranger.status).toBe(403);
    expect(stranger.body.forbidden).toBe(true);
    expect((await call('GET', '/api/status', undefined, false, viaGruitlog('0'.repeat(64)))).status).toBe(401);
    // An admin's address the login provider marks unverified proves nothing.
    const unverified = await call('GET', '/api/status', undefined, false, { headers: { ...viaGruitlog(key).headers, 'X-User-Email-Verified': 'false' } });
    expect(unverified.status).toBe(403);
    expect(unverified.body.error).toMatch(/niet bevestigd/);
    expect((await call('GET', '/api/status', undefined, false, { headers: { ...viaGruitlog(key).headers, 'X-User-Email-Verified': 'true' } })).status).toBe(200);
    // A key header is never a fallback to the session.
    expect((await call('GET', '/api/status', undefined, true, viaGruitlog('wrong'))).status).toBe(401);
  });

  it('refuses a key before the installer is linked', async () => {
    await configure();
    expect((await runAll()).failed).toBeNull();
    expect((await call('GET', '/api/status', undefined, false, viaGruitlog('anything'))).status).toBe(401);
  });

  it('closes its own address only through gruitlog; switched back on (Geavanceerd) it stays on until closed there', async () => {
    await installAndUpdate();
    const direct = await call('POST', '/api/public-access/close', {}, true, { origin: DIRECT });
    expect(direct.status).toBe(409);
    expect(direct.body.error).toContain(`${PUBLIC_URL}/installer/`);
    expect(fakes.cf.workersDev.get('my-installer')).toBe(true);

    const key = installerKey();
    const before = await call('GET', '/api/public-access', undefined, false, viaGruitlog(key));
    expect(before.body).toMatchObject({ linked: true, directUrl: DIRECT, directEnabled: true, shouldClose: true, closable: true, keptOpen: false, via: 'gruitlog' });
    const closed = await call('POST', '/api/public-access/close', {}, false, viaGruitlog(key));
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.behindGruitlog).toMatchObject({ publicAccessRemoved: true, keptOpen: false });
    expect(fakes.cf.workersDev.get('my-installer')).toBe(false);
    expect((await call('GET', '/api/public-access', undefined, false, viaGruitlog(key))).body.directEnabled).toBe(false);

    const opened = await call('POST', '/api/public-access/open', {}, false, viaGruitlog(key));
    expect(opened.body.behindGruitlog).toMatchObject({ publicAccessRemoved: false, keptOpen: true });
    expect(fakes.cf.workersDev.get('my-installer')).toBe(true);
    // Kept open on purpose: a visit through gruitlog leaves it on — only "Open je gruitlog" (closable) still closes it.
    expect((await call('GET', '/api/public-access', undefined, false, viaGruitlog(key))).body).toMatchObject({ directEnabled: true, shouldClose: false, closable: true, keptOpen: true });
    await call('POST', '/api/public-access/close', {}, false, viaGruitlog(key));
    expect(fakes.cf.workersDev.get('my-installer')).toBe(false);
    expect((await call('GET', '/api/public-access', undefined, false, viaGruitlog(key))).body).toMatchObject({ shouldClose: true, keptOpen: false });
  });

  it('a self-update through gruitlog leaves its own address off', async () => {
    await installAndUpdate();
    const key = installerKey();
    await call('POST', '/api/public-access/close', {}, false, viaGruitlog(key));
    fakes.releases.offerSelfUpdate = true;
    const chosen = await call('POST', '/api/release', { version: SELF_UPDATE_VERSION }, false, viaGruitlog(key));
    expect(chosen.body.steps[0].id).toBe('installer:self');
    // Say the upload switched it back on.
    fakes.cf.workersDev.set('my-installer', true);
    const step = await call('POST', '/api/step', { id: 'installer:self' }, false, viaGruitlog(key));
    expect(step.body.status, JSON.stringify(step.body)).toBe('done');
    expect(fakes.cf.scripts.get('my-installer')!.order).toBeGreaterThan(0);
    expect(fakes.cf.workersDev.get('my-installer')).toBe(false);
  });

  it('the page folds the install steps away (a progress line while it runs)', async () => {
    const html = await (await SELF.fetch('https://installer.test/')).text();
    expect(html).toMatch(/<details data-steps-box>\s*<summary class="soft">Details van de installatie<\/summary>[\s\S]*<ol class="steps" data-steps><\/ol>\s*<\/details>/);
    expect(html).not.toMatch(/<details data-steps-box open/);
    expect(html).toContain('<p class="soft hidden" data-progress></p>');
  });

  it('the page lists what the install will use, one per line, in one style', async () => {
    const html = await (await SELF.fetch('https://installer.test/')).text();
    expect(html).toMatch(/<dl class="facts">\s*<dt>Adres<\/dt><dd data-quick-url><\/dd>\s*<dt data-quick-account-label>Cloudflare-account<\/dt><dd data-quick-account><\/dd>\s*<dt>Beheerders<\/dt><dd data-quick-admins><\/dd>\s*<\/dl>/);
  });

  it('the page passes "Open je gruitlog" by the installer behind gruitlog while its own address is still to be closed', async () => {
    const html = await (await SELF.fetch('https://installer.test/')).text();
    expect(html).toContain("'/login?returnTo=' + encodeURIComponent('/installer/?naar=console')");
    // Decided when it's clicked, from the state right then (not whatever the page loaded earlier).
    expect(html).toContain("$('[data-open]').addEventListener('click', toConsole);");
    // In this tab, also behind gruitlog: no new tab every time.
    expect(html).toContain('<a class="button big" data-open>');
    expect(html).not.toContain("a.target = '_blank'");
    // The back link top right goes the same way.
    expect(html).toContain("$('[data-back]').addEventListener('click', toConsole);");
    expect(html).toContain('data-back');
    expect(html).toContain("try { p = await api('api/public-access'); } catch {}");
    // "Open je gruitlog" closes it even when it was switched back on by hand.
    expect(html).toContain("const passesBy = (p) => !!(p && p.closable && p.directEnabled !== false);");
    expect(html).toContain("if (p.closable && p.directEnabled === true && p.via === 'gruitlog') await api('api/public-access/close', {});");
    expect(html).toContain("params.get('naar') === 'console'");
    expect(html).toContain("new URL('../console', location.href)");
  });
});

describe('cross-site requests', () => {
  it('refuses POSTs that are not JSON or come from another site (whatever SameSite the cookie has)', async () => {
    await configure();
    const form = await SELF.fetch('https://installer.test/api/steps/secrets', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
    expect(form.status).toBe(415);
    const cross = await call('POST', '/api/steps/secrets', {}, true, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    expect(cross.status).toBe(403);
    expect((await call('POST', '/api/steps/secrets', {}, true, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).body.status).toBe('done');
  });
});

describe('step requests', () => {
  it("take the step id in the body, so no request path ends in a file extension (gruitlog's bff 404s those)", async () => {
    await configure();
    const status = (await call('GET', '/api/status')).body;
    expect(status.steps.some((s: any) => /\.json$/.test(s.id))).toBe(true); // why this matters
    const page = await (await SELF.fetch('https://installer.test/')).text();
    expect(page).toContain("api('api/step', { id: step.id })");
    expect(page).not.toContain("'api/steps/'");
    expect((await call('POST', '/api/step', { id: 'secrets' })).body.status).toBe('done');
    expect((await call('POST', '/api/step', {})).status).toBe(400);
    expect((await call('POST', '/api/step', { id: 'nope' })).status).toBe(404);
  });
});

describe('an installer that the bootstrapper did not hand over', () => {
  it('has no way in: no account sign-in, no recovery code, no password', async () => {
    expect((await call('GET', '/api/login-options', undefined, false)).body).toEqual({ recoveryCode: false, account: null, awaitingHandoff: false });
    const start = await SELF.fetch('https://installer.test/auth/login', { redirect: 'manual' });
    expect(start.status).toBe(302);
    expect(start.headers.get('Location')).toBe('/?fout=geen-account-aanmelding');
    expect((await call('POST', '/api/handoff', { code: 'x' }, false)).status).toBe(404);
    expect((await call('POST', '/api/login', { password: 'test-installer-password' }, false)).status).toBe(401);
  });
});

// Beheerders: the installer's own list, and the backend's copy
// (INSTANCE_ADMIN_EMAILS) — the console offers the installer by it.
describe('the installation admins', () => {
  it('installed: a new admin reaches the backend right away (the console shows Installatie)', async () => {
    await configure();
    expect((await runAll()).failed).toBeNull();
    const saved = await call('POST', '/api/admins', { emails: 'bert@scouts.test, an@scouts.test' });
    expect(saved.status).toBe(200);
    expect(saved.body.adminsApplied).toBe('applied');
    expect(fakes.cf.secretPuts).toContainEqual({ script: 'gruitlog-backend', name: 'INSTANCE_ADMIN_EMAILS', text: 'bert@scouts.test, an@scouts.test' });
  });

  it('not installed yet: kept, given with the install', async () => {
    await configure();
    const saved = await call('POST', '/api/admins', { emails: 'an@scouts.test' });
    expect(saved.body.adminsApplied).toBe('later');
    expect((await runAll()).failed).toBeNull();
    expect(binding('gruitlog-backend', 'INSTANCE_ADMIN_EMAILS').text).toBe('an@scouts.test');
  });
});

// E-mail (mail.ts): the key goes to the backend and never comes back.
describe('email', () => {
  const FORM = { provider: 'brevo', apiKey: 'xkeysib-1', fromAddress: 'Post@Brouwerij.be', fromName: '' };
  const CONFIG = { provider: 'brevo', apiKey: 'xkeysib-1', fromAddress: 'post@brouwerij.be' };

  it('installed: given to the backend right away, and taken away again', async () => {
    await configure();
    expect((await runAll()).failed).toBeNull();
    expect(binding('gruitlog-backend', 'MAIL_CONFIG')).toBeUndefined();
    expect((await call('POST', '/api/mail', { ...FORM, apiKey: '' })).status).toBe(400);
    expect((await call('POST', '/api/mail', { ...FORM, fromAddress: 'x' })).status).toBe(400);
    const saved = await call('POST', '/api/mail', FORM);
    expect(saved.body).toMatchObject({ mailApplied: 'applied', mail: { provider: 'brevo', fromAddress: 'post@brouwerij.be', fromName: '' } });
    expect(JSON.stringify(saved.body)).not.toContain('xkeysib');
    expect(JSON.parse(fakes.cf.secretPuts.find((p) => p.name === 'MAIL_CONFIG')!.text)).toEqual(CONFIG);
    // The key left empty stays; of another service it is asked for.
    expect((await call('POST', '/api/mail', { ...FORM, apiKey: '', fromName: 'De Proef' })).status).toBe(200);
    expect(JSON.parse(fakes.cf.secretPuts.filter((p) => p.name === 'MAIL_CONFIG').at(-1)!.text)).toEqual({ ...CONFIG, fromName: 'De Proef' });
    expect((await call('POST', '/api/mail', { ...FORM, provider: 'resend', apiKey: '' })).status).toBe(400);
    expect((await call('POST', '/api/mail/off', {})).body.mail).toBeNull();
  });

  it('not installed yet: given with the install', async () => {
    await configure();
    expect((await call('POST', '/api/mail', FORM)).body.mailApplied).toBe('later');
    expect((await runAll()).failed).toBeNull();
    expect(JSON.parse(binding('gruitlog-backend', 'MAIL_CONFIG').text)).toEqual(CONFIG);
  });
});

describe('a release as it is built now', () => {
  it('links the installer behind gruitlog and gives both sides its key at the first install', async () => {
    fakes.cf.kv.set('kv-i', 'gruitlog-installer-INSTALLER_STATE');
    fakes.cf.scripts.set('gruitlog-installer', { metadata: { bindings: [{ type: 'kv_namespace', name: 'INSTALLER_STATE', namespace_id: 'kv-i' }] }, modules: {}, order: 0 });
    const opts = { origin: `https://gruitlog-installer.${SUBDOMAIN}.workers.dev` };
    fakes.releases.offerUpdate = true;
    await configure();
    await call('POST', '/api/release', { version: NEXT_VERSION }, true, opts);
    const run = await runAll(opts);
    expect(run.failed, run.detail).toBeNull();
    expect(binding('gruitlog-bff', 'INSTALLER')).toEqual({ type: 'service', name: 'INSTALLER', service: 'gruitlog-installer' });
    expect(binding('gruitlog-bff', 'INSTALLER_INTERNAL_KEY').text).toMatch(/^[0-9a-f]{64}$/);
    expect(binding('gruitlog-backend', 'INSTALLER_INTERNAL_KEY')).toEqual(binding('gruitlog-bff', 'INSTALLER_INTERNAL_KEY'));
    expect(binding('gruitlog-bff', 'GRUITLOG_VERSION').text).toBe(NEXT_VERSION);
  });
});
