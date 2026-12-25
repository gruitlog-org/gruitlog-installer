// The setup page's JSON API. Everything but signing in (/api/login,
// /api/login-options, /api/handoff) needs a session.
// Nothing here ever returns the Cloudflare token, the client secret or a
// generated secret — only whether they're set.
import type { Env } from './env';
import { checkLoginAllowed, clearedCookie, newSessionCookie, recordLoginFailure, recoveryCodeMatches, sessionEmail, sessionFrom } from './auth';
import { handoff, isBootstrapped } from './bootstrap';
import { canSignInWithAccount } from './oidc';
import { Cloudflare, CloudflareError } from './cloudflare';
import { compareVersions, installable, ReleaseError, releaseIndexFor } from './releases';
import { deployedName, directShouldClose, INSTALLER_KEY_SECRET, installationStarted, isAdmin, loadState, publicUrl, rootSecret, saveState, sealValue, unsealValue, workersDevUrl, type InstallerState } from './state';
import { driveStep, planSteps, selectRelease } from './steps';
import { autoUpdateInfo, autoUpdateSettings, autoUpdateStatus } from './auto-update';
import { mailConfigOf, mailSummary, readMailConfig, type MailConfig } from './mail';
import { MANUAL_ACTIVE_MS } from './auto-update-rules';
import { safeEqual } from './crypto';
import { changesIdentity, providerIdentity, readLoginProvider } from './login-provider';
import { localeOf, messageOf, textsFor, type Messages } from './i18n';

const TOKEN_PERMISSIONS = [
  { key: 'workers_scripts', type: 'edit' },
  { key: 'd1', type: 'edit' },
  { key: 'workers_kv_storage', type: 'edit' },
  { key: 'account_settings', type: 'read' },
];

export const TOKEN_TEMPLATE_URL =
  'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=' +
  encodeURIComponent(JSON.stringify(TOKEN_PERMISSIONS)) +
  '&accountId=*&zoneId=all&name=gruitlog-installer';

const SESSION_TOKEN_TTL_S = 2 * 60 * 60;

// "Scouts Elewijt's Account" → "scouts-elewijt".
export function suggestSubdomain(accountName: string): string {
  const base = accountName
    .toLowerCase()
    .replace(/'s account$|\baccount\b/g, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base || 'gruitlog';
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}

async function body(request: Request): Promise<Record<string, unknown>> {
  if (!(request.headers.get('Content-Type') ?? '').includes('application/json')) return {};
  return ((await request.json().catch(() => ({}))) || {}) as Record<string, unknown>;
}

async function tokenFor(env: Env, state: InstallerState, sessionId: string): Promise<string | null> {
  if (state.cloudflare?.remember && state.cloudflare.token) return unsealValue(env, state, state.cloudflare.token);
  const sealed = await env.INSTALLER_STATE.get<{ iv: string; data: string }>(`session-token:${sessionId}`, 'json');
  return sealed ? unsealValue(env, state, sealed) : null;
}

function cloudflareFor(env: Env, token: string) {
  return new Cloudflare(token, env.CLOUDFLARE_API_BASE);
}

// How this request was let in: a session on the installer's own address
// (recovery code, handoff or account sign-in — with who, when
// known), or forwarded by gruitlog's bff for a logged-in admin.
export type Access = { via: 'session'; sessionId: string; email: string | null } | { via: 'gruitlog'; sessionId: string; email: string };

// gruitlog's bff forwards /installer/* with the shared key and the user's
// identity (it strips both from what the browser sends). A wrong key is
// refused outright; the session cookie isn't looked at then.
async function gruitlogAccess(env: Env, state: InstallerState, request: Request, t: Messages): Promise<Access | Response | null> {
  const key = request.headers.get('X-Installer-Key');
  if (key === null) return null;
  const expected = state.behindGruitlog && state.secrets ? (JSON.parse(await unsealValue(env, state, state.secrets)) as Record<string, string>)[INSTALLER_KEY_SECRET] : undefined;
  if (!expected || !safeEqual(key, expected)) return json({ error: t.api.badGruitlogKey }, 401);
  const email = (request.headers.get('X-User-Email') ?? '').trim().toLowerCase();
  if (!email || !isAdmin(state, email)) return json({ error: t.api.notAdmin(email || t.api.thisAccount), forbidden: true }, 403);
  // The admin list is by e-mail: an address the login provider says isn't
  // verified proves nothing (absent = the provider doesn't say, as for the invites).
  if (request.headers.get('X-User-Email-Verified') === 'false') return json({ error: t.api.emailNotVerified(email), forbidden: true }, 403);
  return { via: 'gruitlog', sessionId: `gruitlog:${email}`, email };
}

// The installer's own Worker name, from its workers.dev address
// (<script>.<subdomain>.workers.dev) — the bff's service binding needs it.
export function installerScript(state: InstallerState, request: Request): string {
  const host = new URL(request.url).hostname;
  const suffix = `.${state.cloudflare?.subdomain}.workers.dev`;
  const label = host.endsWith(suffix) ? host.slice(0, -suffix.length) : '';
  if (/^[a-z0-9-]+$/.test(label)) return label;
  return state.behindGruitlog?.script ?? deployedName(state, 'gruitlog-installer');
}

// MAIL_CONFIG on gruitlog-backend right away, when it exists and the token's at
// hand; else the next Installeren/Bijwerken gives it.
async function applyMail(env: Env, state: InstallerState, sessionId: string, config: MailConfig | null): Promise<'applied' | 'later'> {
  const token = await tokenFor(env, state, sessionId);
  const accountId = state.cloudflare?.accountId;
  const cf = token && accountId ? cloudflareFor(env, token) : null;
  const script = deployedName(state, 'gruitlog-backend');
  if (!cf || !accountId || !state.installed || !(await cf.scriptExists(accountId, script))) {
    delete state.steps['worker:gruitlog-backend'];
    return 'later';
  }
  if (config) await cf.putSecret(accountId, script, 'MAIL_CONFIG', JSON.stringify(config));
  else if ((await cf.scriptBindings(accountId, script))?.some((b) => b.name === 'MAIL_CONFIG')) await cf.deleteSecret(accountId, script, 'MAIL_CONFIG');
  return 'applied';
}

// INSTANCE_ADMIN_EMAILS on gruitlog-backend right away, when it exists and the
// token's at hand (else the next Installeren/Bijwerken gives it — the
// backend's step is redone). Without this, a new admin could open the
// installer (it reads its own list) but the console wouldn't offer it.
async function applyAdmins(env: Env, state: InstallerState, sessionId: string, admins: string): Promise<'applied' | 'later'> {
  const token = await tokenFor(env, state, sessionId);
  const accountId = state.cloudflare?.accountId;
  const cf = token && accountId ? cloudflareFor(env, token) : null;
  if (!cf || !accountId || !state.installed || !(await cf.scriptExists(accountId, deployedName(state, 'gruitlog-backend')))) {
    delete state.steps['worker:gruitlog-backend'];
    return 'later';
  }
  await cf.putSecret(accountId, deployedName(state, 'gruitlog-backend'), 'INSTANCE_ADMIN_EMAILS', admins);
  return 'applied';
}

export async function status(env: Env, state: InstallerState, sessionId: string, access: Access | undefined, t: Messages) {
  const url = publicUrl(state);
  const steps = state.release ? planSteps(state.release.blueprint, state, t).map((s) => ({ ...s, ...(state.steps[s.id] ?? { status: 'todo' }) })) : [];
  return {
    tokenTemplateUrl: TOKEN_TEMPLATE_URL,
    cloudflare: state.cloudflare
      ? { accountId: state.cloudflare.accountId, accountName: state.cloudflare.accountName, subdomain: state.cloudflare.subdomain, remember: state.cloudflare.remember, tokenAvailable: !!(await tokenFor(env, state, sessionId)) }
      : null,
    address: url ? { publicUrl: url, callbackUrl: `${url}/callback`, logoutUrl: url, customDomain: state.customDomain ?? null, workersDevUrl: workersDevUrl(state) } : null,
    mail: mailSummary(await mailConfigOf(env, state)),
    login: state.login
      ? {
          issuer: state.login.issuer,
          clientId: state.login.clientId,
          clientSecretSet: true,
          scopes: state.login.scopes ?? null,
        }
      : null,
    admins: state.admins ?? null,
    release: state.release ? { version: state.release.version, components: state.release.manifest.components } : null,
    locked: installationStarted(state),
    steps,
    installed: state.installed ?? null,
    probeUrl: url && state.probePath ? `${url}${state.probePath}` : null,
    access: access ? { via: access.via, email: access.email } : null,
    // Who the bootstrapper set it up for, and the provider admins sign in to this page with.
    bootstrapped: state.bootstrap
      ? {
          owner: state.bootstrap.owner.email,
          issuer: state.bootstrap.login?.issuer ?? null,
        }
      : null,
    installer: { release: env.INSTALLER_RELEASE ?? null, selfUpdate: state.selfUpdate ?? null },
    // Set by the bootstrapper only (shown, never changed here).
    instance: state.instance ?? { kind: 'single', channel: 'stable' },
    // Automatic updates, from the state only (GET /api/auto-update adds the release waiting).
    autoUpdate: autoUpdateStatus(state),
    behindGruitlog: state.behindGruitlog
      ? { installerUrl: url ? `${url}/installer/` : null, publicAccessRemoved: !!state.behindGruitlog.publicAccessRemoved, keptOpen: !!state.behindGruitlog.keptOpen }
      : null,
  };
}

export async function handleApi(request: Request, env: Env, path: string): Promise<Response> {
  // The request's language (the page sends its own as Accept-Language, i18n.ts).
  const t = textsFor(request);
  if (!rootSecret(env)) return json({ error: t.api.noStateKey }, 500);

  // No cross-site requests, and JSON bodies only: another site must never
  // drive this API with the admin's cookie — the installer session's, or
  // gruitlog's behind /installer (SameSite=Lax; this doesn't rely on that).
  if (request.method !== 'GET') {
    if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return json({ error: t.api.crossSite }, 403);
    if (!(request.headers.get('Content-Type') ?? '').includes('application/json')) return json({ error: t.api.expectJson }, 415);
  }

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';

  // Which ways in this installer has (the page shows those).
  if (path === '/api/login-options' && request.method === 'GET') {
    const state = await loadState(env);
    return json({
      recoveryCode: !!state.bootstrap?.recoveryHash,
      account: canSignInWithAccount(state) ? { issuer: state.bootstrap!.login!.issuer } : null,
      // Uploaded by the bootstrapper, not handed over yet: only its link gets in.
      awaitingHandoff: !state.bootstrap && isBootstrapped(env, state),
    });
  }

  // The recovery code: the way in when signing in with an account can't.
  if (path === '/api/login' && request.method === 'POST') {
    if (!(await checkLoginAllowed(env, ip))) return json({ error: t.api.tooManyAttempts }, 429);
    const { recoveryCode } = await body(request);
    const state = await loadState(env);
    if (typeof recoveryCode !== 'string' || !(await recoveryCodeMatches(state, recoveryCode))) {
      await recordLoginFailure(env, ip);
      return json({ error: t.api.wrongRecoveryCode }, 401);
    }
    const session = await newSessionCookie(env);
    return json({ ok: true }, 200, { 'Set-Cookie': session.cookie });
  }

  // The bootstrapper's link: /handoff?code=… → the page posts the code here.
  if (path === '/api/handoff' && request.method === 'POST') {
    if (!(await checkLoginAllowed(env, ip))) return json({ error: t.api.tooManyAttempts }, 429);
    const { code } = await body(request);
    const state = await loadState(env);
    const outcome = await handoff(env, state, typeof code === 'string' ? code.trim() : '', installerScript(state, request), t);
    if (!outcome.ok) {
      if (outcome.reason === 'wrong') await recordLoginFailure(env, ip);
      return json({ error: outcome.error, reason: outcome.reason }, outcome.status);
    }
    await saveState(env, state);
    return json({ ok: true, recoveryCode: outcome.recoveryCode, email: outcome.email, firstImport: outcome.firstImport }, 200, { 'Set-Cookie': outcome.cookie });
  }

  const state = await loadState(env);
  const viaGruitlog = await gruitlogAccess(env, state, request, t);
  if (viaGruitlog instanceof Response) return viaGruitlog;
  let access: Access | null = viaGruitlog;
  if (!access) {
    const id = await sessionFrom(env, request);
    if (!id) return json({ error: t.api.notSignedIn }, 401);
    access = { via: 'session', sessionId: id, email: await sessionEmail(env, id) };
  }
  const sessionId = access.sessionId;

  if (path === '/api/logout' && request.method === 'POST') {
    await env.INSTALLER_STATE.delete(`session-token:${sessionId}`);
    return json({ ok: true }, 200, access.via === 'session' ? { 'Set-Cookie': clearedCookie } : {});
  }

  if (path === '/api/status' && request.method === 'GET') return json(await status(env, state, sessionId, access, t));

  try {
    if (path === '/api/cloudflare' && request.method === 'POST') {
      const { token, remember, accountId, subdomain: wantedSubdomain } = await body(request);
      if (typeof token !== 'string' || token.trim().length < 20) return json({ error: t.api.pasteToken }, 400);
      const cf = cloudflareFor(env, token.trim());
      const accounts = await cf.listAccounts();
      if (accounts.length === 0) return json({ error: t.api.noAccounts }, 400);
      const account = accountId ? accounts.find((a) => a.id === accountId) : accounts.length === 1 ? accounts[0] : null;
      if (!account) return json({ needsAccount: true, accounts: accounts.map((a) => ({ id: a.id, name: a.name })) });
      if (installationStarted(state) && state.cloudflare && state.cloudflare.accountId !== account.id) {
        return json({ error: t.api.otherAccount(state.cloudflare.accountName) }, 409);
      }
      let subdomain = await cf.getWorkersSubdomain(account.id);
      if (!subdomain) {
        // A brand-new account: register its workers.dev subdomain here instead
        // of sending the admin to the dashboard.
        if (typeof wantedSubdomain !== 'string' || !wantedSubdomain) {
          return json({ needsSubdomain: true, suggestion: suggestSubdomain(account.name) });
        }
        const name = wantedSubdomain.trim().toLowerCase();
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
          return json({ error: t.api.badSubdomain }, 400);
        }
        try {
          subdomain = await cf.registerWorkersSubdomain(account.id, name);
        } catch (err) {
          if (err instanceof CloudflareError) return json({ error: t.api.subdomainFailed(err.message) }, 400);
          throw err;
        }
      }
      // A cheap read of D1 checks the token reaches D1 at all; write rights show during the install.
      await cf.findD1(account.id, deployedName(state, 'gruitlog-backend'));
      const keep = remember !== false;
      state.cloudflare = {
        accountId: account.id,
        accountName: account.name,
        subdomain,
        remember: keep,
        ...(keep ? { token: await sealValue(env, state, token.trim()) } : {}),
      };
      if (!keep) await env.INSTALLER_STATE.put(`session-token:${sessionId}`, JSON.stringify(await sealValue(env, state, token.trim())), { expirationTtl: SESSION_TOKEN_TTL_S });
      else await env.INSTALLER_STATE.delete(`session-token:${sessionId}`);
      await saveState(env, state);
      return json(await status(env, state, sessionId, access, t));
    }

    if (path === '/api/login-provider' && request.method === 'POST') {
      const b = await body(request);
      // Installed: another provider (or client) means other (issuer, sub)
      // values for everyone: nobody would get in any more. Not offered; the
      // same provider and client (a new secret, scopes) are still saved here.
      if (state.installed && state.login && changesIdentity(providerIdentity(b), state.login)) {
        return json({ error: t.api.loginLocked }, 409);
      }
      const read = await readLoginProvider(env, state, b, state.login, t);
      if (!read.ok) return json({ error: read.error, ...(read.checks ? { checks: read.checks } : {}) }, read.status);
      state.login = read.login;
      // Already installed? Re-deploy the backend and the bff (which signs
      // people in with them) with the new settings — "Verder installeren" applies it.
      for (const step of ['worker:gruitlog-backend', 'worker:gruitlog-bff', 'verify']) delete state.steps[step];
      await saveState(env, state);
      return json({ ...(await status(env, state, sessionId, access, t)), checks: read.checks });
    }

    if (path === '/api/address' && request.method === 'POST') {
      const { customDomain } = await body(request);
      const host = typeof customDomain === 'string' ? customDomain.trim().toLowerCase().replace(/\.$/, '') : '';
      if (host && !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
        return json({ error: t.api.badDomain }, 400);
      }
      if ((state.customDomain ?? '') !== host) {
        if (host) state.customDomain = host;
        else delete state.customDomain;
        // Already installed: re-deploy with the new address (the bff step
        // attaches the domain; login:uris registers it at the login provider).
        for (const step of ['worker:gruitlog-backend', 'worker:gruitlog-bff', 'login:uris', 'verify']) delete state.steps[step];
      }
      await saveState(env, state);
      return json(await status(env, state, sessionId, access, t));
    }

    if (path === '/api/admins' && request.method === 'POST') {
      const { emails } = await body(request);
      const list = (typeof emails === 'string' ? emails : '')
        .split(/[,;\s]+/)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
      if (list.length === 0) return json({ error: t.api.noEmails }, 400);
      const bad = list.filter((e) => !/^(\*|[^@\s]+)@[^@\s]+\.[^@\s]+$/.test(e));
      if (bad.length) return json({ error: t.api.badEmails(bad.join(', ')) }, 400);
      state.admins = list.join(', ');
      // The backend's copy (INSTANCE_ADMIN_EMAILS — who may create orgs, and
      // who the console offers the installer to) right away, like mail.
      const applied = await applyAdmins(env, state, sessionId, state.admins);
      await saveState(env, state);
      return json({ ...(await status(env, state, sessionId, access, t)), adminsApplied: applied });
    }

    // How mail goes out (mail.ts), or no more.
    if ((path === '/api/mail' || path === '/api/mail/off') && request.method === 'POST') {
      const config = path === '/api/mail/off' ? null : readMailConfig(await body(request), await mailConfigOf(env, state));
      if (typeof config === 'string') return json({ error: config === 'key' ? t.api.mailKey : t.api.mailAddress }, 400);
      if (config) state.mail = await sealValue(env, state, JSON.stringify(config));
      else delete state.mail;
      const applied = await applyMail(env, state, sessionId, config);
      await saveState(env, state);
      return json({ ...(await status(env, state, sessionId, access, t)), mailApplied: applied });
    }

    // Automatic updates (auto-update.ts): what the page and the console show,
    // and the page's settings (Uitstellen, time zone, try again).
    if (path === '/api/auto-update' && request.method === 'GET') return json(await autoUpdateInfo(env, state));
    if (path === '/api/auto-update' && request.method === 'POST') {
      const changed = autoUpdateSettings(state, await body(request), t, localeOf(request));
      if ('error' in changed) return json({ error: changed.error }, 400);
      await saveState(env, state);
      return json(await autoUpdateInfo(env, state));
    }

    if (path === '/api/releases' && request.method === 'GET') {
      const index = await releaseIndexFor(env.RELEASES_INDEX_URL, state.instance?.channel);
      return json({ latest: index.latest, installed: state.installed?.version ?? null, releases: installable(index).map((r) => ({ version: r.version, prerelease: r.prerelease, releasedAt: r.released_at, notesUrl: r.notes_url })) });
    }

    if (path === '/api/release' && request.method === 'POST') {
      const { version } = await body(request);
      // Installed: only a newer version (an update — every step runs again).
      if (state.installed && compareVersions(String(version), state.installed.version) <= 0) {
        return json({ error: t.api.notNewer(state.installed.version) }, 409);
      }
      const index = await releaseIndexFor(env.RELEASES_INDEX_URL, state.instance?.channel);
      const entry = installable(index).find((r) => r.version === version);
      if (!entry) return json({ error: t.api.unknownRelease(String(version)) }, 400);
      await selectRelease(env, state, entry, installerScript(state, request), t);
      await saveState(env, state);
      return json(await status(env, state, sessionId, access, t));
    }

    // The installer's own address. It moves behind gruitlog by itself: the
    // bff is linked when it's deployed (steps.ts), and the first request
    // that comes through gruitlog — "Open je gruitlog" passes by — closes
    // the own address (POST close, from the page). That request is the
    // proof the installer stays reachable. Geavanceerd can open it again
    // ("kept open" — until the next "Open je gruitlog", or closed there).
    if (path.startsWith('/api/public-access')) {
      if (!state.installed || !state.cloudflare) return json({ error: t.api.installFirst }, 409);
      const token = await tokenFor(env, state, sessionId);
      const cf = token ? cloudflareFor(env, token) : null;
      const script = state.behindGruitlog?.script ?? installerScript(state, request);
      const directUrl = `https://${script}.${state.cloudflare.subdomain}.workers.dev`;

      if (path === '/api/public-access' && request.method === 'GET') {
        return json({
          linked: !!state.behindGruitlog,
          installerUrl: `${publicUrl(state)}/installer/`,
          directUrl,
          // Live from Cloudflare: a re-upload of the installer (the bootstrapper again) turns it back on.
          directEnabled: cf ? await cf.isOnWorkersDev(state.cloudflare.accountId, script).catch(() => null) : null,
          keptOpen: !!state.behindGruitlog?.keptOpen,
          // Closed by itself on a visit through gruitlog…
          shouldClose: directShouldClose(state),
          // …and in any case by "Open je gruitlog" (also when it was switched back on by hand).
          closable: !!state.behindGruitlog,
          via: access.via,
        });
      }
      if (!state.behindGruitlog) return json({ error: t.api.notLinked }, 409);
      if (!cf) return json({ error: t.api.tokenAgain, needsToken: true }, 409);

      if (path === '/api/public-access/close' && request.method === 'POST') {
        // Only from a request that came through gruitlog: that's the proof
        // the installer stays reachable once its own address is gone.
        if (access.via !== 'gruitlog') return json({ error: t.api.closeThroughGruitlog(`${publicUrl(state)}/installer/`) }, 409);
        await cf.setWorkersDev(state.cloudflare.accountId, state.behindGruitlog.script, false);
        state.behindGruitlog.publicAccessRemoved = true;
        delete state.behindGruitlog.keptOpen;
        await saveState(env, state);
        return json(await status(env, state, sessionId, access, t));
      }

      if (path === '/api/public-access/open' && request.method === 'POST') {
        await cf.setWorkersDev(state.cloudflare.accountId, state.behindGruitlog.script, true);
        state.behindGruitlog.publicAccessRemoved = false;
        state.behindGruitlog.keptOpen = true;
        await saveState(env, state);
        return json(await status(env, state, sessionId, access, t));
      }
    }

    // POST /api/step {id} — what the page uses: the id in the body, because
    // an id like "assets:…-01.json" in the path looks like a file to
    // gruitlog's bff, which 404s unexpected extensions before routing.
    // /api/steps/:id is the older form of the same.
    const stepMatch = path.match(/^\/api\/steps\/(.+)$/);
    const isStep = request.method === 'POST' && (path === '/api/step' || !!stepMatch);
    if (isStep) {
      const stepId = stepMatch ? decodeURIComponent(stepMatch[1]) : (await body(request)).id;
      if (typeof stepId !== 'string') return json({ error: t.api.giveStep }, 400);
      const id = stepId;
      const missing = [
        !state.cloudflare && t.api.missing.cloudflare,
        !state.login && t.api.missing.login,
        !state.admins && t.api.missing.admins,
        !state.release && t.api.missing.release,
      ].filter(Boolean);
      if (missing.length) return json({ error: t.api.firstStill(missing.join(', ')) }, 409);
      if (!planSteps(state.release!.blueprint, state, t).some((s) => s.id === id)) return json({ error: t.api.unknownStep(id) }, 404);
      // The self-update comes first; nothing of gruitlog changes until it's done.
      if (state.release!.blueprint.installer && id !== 'installer:self' && state.steps['installer:self']?.status !== 'done') {
        return json({ error: t.api.selfUpdateFirst }, 409);
      }
      // An automatic update runs its steps (auto-update.ts) - never a step
      // by hand at the same time. Stuck for 15 minutes: the page takes over.
      const auto = state.autoUpdate;
      if (auto?.running) {
        if (Date.now() - Date.parse(auto.running.lastStepAt ?? auto.running.startedAt) < MANUAL_ACTIVE_MS || (auto.lock && Date.parse(auto.lock) > Date.now())) {
          return json({ error: t.api.autoUpdateRunning(auto.running.version) }, 409);
        }
        delete auto.running;
      }
      const token = await tokenFor(env, state, sessionId);
      if (!token) return json({ error: t.api.tokenAgain, needsToken: true }, 409);
      const outcome = await driveStep(id, { env, state, cf: cloudflareFor(env, token), t, installerScript: installerScript(state, request), viaGruitlog: access.via === 'gruitlog' });
      // Finished by hand: an automatic update of this version is over too.
      if (state.installed && state.autoUpdate?.running && state.installed.version === state.autoUpdate.running.version) delete state.autoUpdate.running;
      await saveState(env, state);
      return json({ id, ...outcome }, 200);
    }
  } catch (err) {
    if (err instanceof CloudflareError) return json({ error: t.api.cloudflare(err.message) }, err.status === 401 || err.status === 403 ? 400 : 502);
    if (err instanceof ReleaseError) return json({ error: messageOf(err, t) }, 502);
    throw err;
  }

  return json({ error: 'Not found' }, 404);
}
