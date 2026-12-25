export interface Env {
  // The installer's own state (see state.ts). Created by the bootstrapper
  // (title gruitlog-installer-INSTALLER_STATE).
  INSTALLER_STATE: KVNamespace;
  // Set once by the bootstrapper (gruitlog.kaboutersoft.be), random, never
  // changed: the root of the key that encrypts the stored Cloudflare token
  // and the generated secrets (crypto.ts), and signs the session cookies.
  // Admins sign in with their account (oidc.ts) or the recovery code.
  INSTALLER_STATE_KEY?: string;
  // The bootstrapper's handoff (bootstrap.ts), imported into the state once.
  BOOTSTRAP_CONFIG?: string;
  // The release this installer was uploaded from.
  INSTALLER_RELEASE?: string;
  // releases.json of gruitlog-releases (not the rate-limited GitHub API).
  RELEASES_INDEX_URL: string;
  // Automatic updates (auto-update.ts): service bindings the installer gives
  // itself on its own update (steps.ts 'installer:self') - the backend for
  // the quiet check (/internal/activity). Absent on a fresh one: window-only check.
  BACKEND?: Fetcher;
  // The runner of an automatic update (auto-update-runner.ts): a SQLite
  // Durable Object of this Worker, given by its own update. Absent: the
  // cron runs one step per tick.
  AUTO_UPDATE_RUNNER?: DurableObjectNamespace;
  // Tests only: the Cloudflare API base URL.
  CLOUDFLARE_API_BASE?: string;
}
