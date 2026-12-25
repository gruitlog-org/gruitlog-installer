// The installer's state, one JSON document in KV. Sensitive values are
// sealed (crypto.ts): the Cloudflare token (only when "onthouden"), the
// login provider's client secret, and the generated gruitlog secrets.
import type { Env } from './env';
import { randomBytes, seal, toBase64, unseal, type Sealed } from './crypto';
import type { Manifest } from './releases';

export interface Blueprint {
  // In deploy order (a Worker's service bindings point at Workers before it).
  workers: { name: string; public_entry: boolean; assets: boolean; file: string }[];
  databases: { name: string; tracked: boolean }[];
  kv: string[];
  assetManifest: string | null;
  assetChunks: string[];
  // Set when choosing an update whose release carries a newer installer.
  installer?: InstallerTarget;
}

// The self-update of an update: the release's installer is uploaded over
// this one before anything of gruitlog changes (steps.ts 'installer:self').
export interface InstallerTarget {
  file: string;
  // This installer's own Worker name.
  script: string;
}

export interface StepRecord {
  status: 'done' | 'failed';
  at: string;
  detail?: string;
}

// The login provider as the installer keeps it (gruitlog's DEFAULT_IDP_*).
export type LoginSettings = NonNullable<InstallerState['login']>;

export interface InstanceSettings {
  // The backend's ORG_CREATION: 'single' (one org), 'admins' (the admins
  // create and import several), 'internal' (the demo: the bootstrapper's demo orgs).
  kind: 'single' | 'admins' | 'internal';
  // 'dev': development builds (releases-dev.json) are offered too.
  channel: 'stable' | 'dev';
  // The demo only: where its console's "Eigen installatie" link points
  // (the backend's DEMO_INSTALL_URL) — the bootstrapper's own address.
  startUrl?: string;
}

// This page's own sign-in client (oidc.ts): the bootstrapper's, at arcanum-auth.
export interface SignInClient {
  issuer: string;
  clientId: string;
  clientSecret: Sealed;
}

export interface InstallerState {
  v: 1;
  salt: string;
  // Several installations can live on one Cloudflare account: this one's name is the start of every Worker, database and KV
  // namespace it makes — `<name>-bff`. Set once, by the
  // bootstrapper's handover, before anything exists. Unset = "gruitlog", the
  // names every installation had before (nothing of theirs is renamed).
  instanceName?: string;
  cloudflare?: { accountId: string; accountName: string; subdomain: string; remember: boolean; token?: Sealed };
  login?: {
    issuer: string;
    clientId: string;
    clientSecret: Sealed;
    authorizationEndpoint: string;
    // Google rejects `offline_access`; unset = the platform default scopes.
    scopes?: string;
  };
  admins?: string;
  // How it sends mail (mail.ts); unset: not at all.
  mail?: Sealed;
  // The installation's own domain (a Workers Custom Domain on the bff, in a
  // zone of this account — no Cloudflare for SaaS). Unset = workers.dev only.
  customDomain?: string;
  release?: { version: string; manifestUrl: string; manifest: Manifest; blueprint: Blueprint };
  secrets?: Sealed;
  resources: { d1: Record<string, string>; kv: Record<string, string>; ratelimitNamespaceId?: string };
  steps: Record<string, StepRecord>;
  assets?: { jwt: string; needed: string[]; completionJwt?: string; startedAt: string; used?: boolean };
  // A real asset of the installation (the hashed logo) — the setup page
  // loads it to see the installation is live end to end.
  probePath?: string;
  installed?: { version: string; at: string };
  // The installer behind gruitlog: the bff gets a service binding to this
  // Worker (`script`) when it's deployed and forwards /installer/* for
  // logged-in admins, with a shared key (INSTALLER_INTERNAL_KEY in
  // `secrets`). `publicAccessRemoved`: its own workers.dev address was
  // switched off (through gruitlog). `keptOpen`: switched back on under
  // Geavanceerd — stays on until it's closed there.
  behindGruitlog?: { script: string; publicAccessRemoved?: boolean; keptOpen?: boolean };
  // What kind of installation this is, and which releases it follows — set
  // only by the bootstrapper's handover (for the platform's own
  // installations), kept here so every update and self-update keeps it.
  // Unset: one organization, stable releases.
  instance?: InstanceSettings;
  // Made by the bootstrapper (bootstrap.ts): who set it up, the OAuth client
  // at its login provider that admins sign in to this page with (oidc.ts —
  // also the one gruitlog starts with), the handoff codes already used, and
  // the recovery code (its SHA-256 only).
  bootstrap?: {
    importedAt: string;
    owner: { email: string; sub: string };
    login?: SignInClient;
    handoffs: string[];
    recoveryHash?: string;
  };
  // The last self-update: from which installer to which, and the Cloudflare
  // deployment that was live before it (to roll back to in the dashboard).
  selfUpdate?: { from: string | null; to: string; at: string; previousDeploymentId: string | null; previousVersionId: string | null };
  // This installer's own Worker name, as last seen by a step (verify, its
  // own update): what the cron (no request to read it from) uploads over.
  installerScript?: string;
  // Automatic updates (auto-update.ts).
  autoUpdate?: AutoUpdateState;
}

export interface AutoUpdateState {
  // IANA time zone of the quiet hours (default Europe/Brussels).
  timeZone?: string;
  // The language of the update's texts in the state: the page's, when settings were last saved.
  locale?: 'nl' | 'fr' | 'en';
  // "Uitstellen": no automatic update before this time (at most 14 days).
  postponedUntil?: string;
  // An automatic update under way: the version, the night (local date) it
  // started, retries of the current step.
  running?: {
    version: string;
    from: string | null;
    startedAt: string;
    night: string;
    retries: number;
    notesUrl?: string;
    // The last step run, and whether the runner (Durable Object) has taken over.
    lastStepAt?: string;
    runner?: boolean;
  };
  // A tick running a step (one at a time): until when.
  lock?: string;
  // Who holds it: the runner, or a tick (the cron without the runner).
  lockBy?: 'runner' | 'tick';
  // Failed automatic updates of `version`: the first is retried the next
  // night, the second pauses until someone acts on the page.
  failure?: { version: string; count: number; night: string; step: string; detail: string; at: string };
  paused?: boolean;
  // Nights in a row an update was due but the installation was never quiet.
  blocked?: { first: string; last: string; nights: number };
  // The last automatic update that finished, or stopped.
  last?: { version: string; at: string; ok: boolean; step?: string; detail?: string };
  // The installer's own Cron Trigger could not be set (e.g. the account's
  // Cron Trigger limit): without it nothing runs, so the page must say so.
  schedule?: { detail: string; at: string };
}

const KEY = 'state';

// The shared key the bff sends with every forwarded /installer/* request.
export const INSTALLER_KEY_SECRET = 'INSTALLER_INTERNAL_KEY';

export async function loadState(env: Env): Promise<InstallerState> {
  const stored = await env.INSTALLER_STATE.get<InstallerState>(KEY, 'json');
  // A new installation: called gruitlog, unless the bootstrapper gives it another name.
  if (!stored) return { v: 1, salt: toBase64(randomBytes(16)), instanceName: DEFAULT_INSTANCE, resources: { d1: {}, kv: {} }, steps: {} };
  return withPresentNames(stored);
}

// KV takes one write per second per key: steps that finish quickly one after
// the other (nothing left to upload, say) hit "KV PUT failed: 429 Too Many
// Requests". Wait and write again, instead of failing the request (behind
// gruitlog the page then only sees the bff's "Installer unavailable").
export async function saveState(env: Env, state: InstallerState, wait = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  const value = JSON.stringify(state);
  for (let attempt = 1; ; attempt++) {
    try {
      return await env.INSTALLER_STATE.put(KEY, value);
    } catch (err) {
      if (attempt >= 5 || !/\b429\b/.test(String((err as Error)?.message))) throw err;
      await wait(1100 * attempt);
    }
  }
}

// The root of every key the installer derives (sealing, session cookies):
// the bootstrapper's random state key.
export function rootSecret(env: Env): string {
  return env.INSTALLER_STATE_KEY || '';
}

export const sealValue = (env: Env, state: InstallerState, value: string) => seal(value, rootSecret(env), state.salt);
export const unsealValue = (env: Env, state: InstallerState, value: Sealed) => unseal(value, rootSecret(env), state.salt);

// Releases name their parts `gruitlog-…` (the logical names, also the keys
// of this state's steps and resources); on the account they carry the
// instance's name. With the default name that's the same name.
export const DEFAULT_INSTANCE = 'gruitlog';

// Until 0.9.0 gruitlog's parts were called `radjow-...`. A release from then
// still says so: the same parts.
export const logicalName = (name: string) => name.replace(/^radjow-/, 'gruitlog-');

// A state from before 0.9.2, under the names this installer uses. What exists
// on Cloudflare keeps the name it was made with: `radjow`, or its own.
export function withPresentNames(stored: InstallerState & { behindRadjow?: InstallerState['behindGruitlog'] }): InstallerState {
  const { behindRadjow, ...state } = stored;
  const keys = <T>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).map(([key, value]) => [key.replace(/^(\w+:)?radjow-/, '$1gruitlog-'), value]));
  state.instanceName ??= 'radjow';
  if (behindRadjow) state.behindGruitlog ??= behindRadjow;
  state.steps = keys(state.steps);
  state.resources = { ...state.resources, d1: keys(state.resources.d1), kv: keys(state.resources.kv) };
  const blueprint = state.release?.blueprint;
  if (blueprint) {
    for (const w of blueprint.workers) w.name = logicalName(w.name);
    for (const d of blueprint.databases) d.name = logicalName(d.name);
    blueprint.kv = blueprint.kv.map(logicalName);
  }
  return state;
}
export const INSTANCE_NAME = /^[a-z][a-z0-9-]{0,19}$/;
export const instanceOf = (state: InstallerState) => state.instanceName ?? DEFAULT_INSTANCE;
export function deployedName(state: InstallerState, logical: string): string {
  return logicalName(logical).replace(/^gruitlog-/, `${instanceOf(state)}-`);
}

// The bff on the account's workers.dev subdomain — always there, also as a fallback.
export function workersDevUrl(state: InstallerState): string | null {
  return state.cloudflare?.subdomain ? `https://${deployedName(state, 'gruitlog-bff')}.${state.cloudflare.subdomain}.workers.dev` : null;
}

// The installation's address: its own domain if it has one, else workers.dev.
export function publicUrl(state: InstallerState): string | null {
  if (!state.cloudflare) return null;
  return state.customDomain ? `https://${state.customDomain}` : workersDevUrl(state);
}

// Whether the installer's own address should be off: linked to gruitlog,
// not kept open on purpose.
export const directShouldClose = (state: InstallerState) => !!state.behindGruitlog && !state.behindGruitlog.keptOpen;

// Once anything exists on the account, the account and address are locked:
// changing them would orphan what's there.
export function installationStarted(state: InstallerState): boolean {
  return Object.keys(state.resources.d1).length > 0 || Object.keys(state.steps).some((s) => s.startsWith('worker:'));
}

// "Bert@X.be" against "bert@x.be, *@leiding.be" — the same allowlist the
// platform uses for INSTANCE_ADMIN_EMAILS.
export function isAdmin(state: InstallerState, email: string): boolean {
  const address = email.trim().toLowerCase();
  const domain = address.split('@')[1];
  if (!domain) return false;
  return (state.admins ?? '')
    .split(/[,;\s]+/)
    .filter(Boolean)
    .some((entry) => entry === address || entry === `*@${domain}`);
}
