# gruitlog-installer

Installs [gruitlog](https://github.com/gruitlog-org) on a brewery's **own**
Cloudflare account, so its recipes and registers live there and nowhere else.
It deploys the three gruitlog Workers from a published release
([gruitlog-releases](https://github.com/gruitlog-org/gruitlog-releases)), creates
their database and storage, generates every secret, and keeps the
installation up to date. Cloudflare only.

Not in use yet: the bootstrapper that puts it on an account
(`gruitlog-bootstrapper`, below) is still to be made, and there is no release.

Taken from [arcanum-installer](https://github.com/arcanum-pos/arcanum-installer)
(commit `5a0e195`), same author, same licence. Left out: Kubernetes, Docker and
compose, e-mail and SMS settings, QR sign-in, and moving an installation to
another login provider. A fix in one belongs in the other.

## From gruitlog.kaboutersoft.be (bootstrapped)

1. Sign in at gruitlog.kaboutersoft.be → **Eigen installatie**. No Cloudflare
   account yet? The page explains how to make one (free). **Maak een
   token** opens Cloudflare's token page with the permissions filled in;
   paste the token back.
2. In that one request the bootstrapper checks the token, picks the
   account (or asks which), registers its workers.dev subdomain if it has
   none, creates this installation's own OAuth client at
   `login.kaboutersoft.be`, uploads this installer (from the latest
   release) with its KV and two secrets, and sends you to
   `https://gruitlog-installer.<subdomain>.workers.dev/handoff?code=…`. The
   token is never stored on kaboutersoft.be's side.
3. The handoff signs you in and shows a **recovery code once** — keep it.
   From then on you sign in with your account (`login.kaboutersoft.be`), or
   with the recovery code if that ever can't be reached.
4. One screen: **Installeren** (the latest release, everything else filled
   in). **Geavanceerd** has your own domain, your own login provider, the
   token, the admins and the installer's own address. When it's done:
   **Open je gruitlog** — which also moves the installer behind gruitlog
   (below).

### The contract with the bootstrapper

Two secrets on the Worker `<name>-installer` (plus its KV
`INSTALLER_STATE`, title `<name>-installer-INSTALLER_STATE`, reused when it
exists — `<name>` is the installation's, below):

- `INSTALLER_STATE_KEY` — random, set on the first upload and **never
  changed** (a re-run of the bootstrapper keeps it with `keep_bindings`):
  the root of the key that seals the state.
- `BOOTSTRAP_CONFIG` — JSON:

  ```json
  {
    "version": 1,
    "cloudflareToken": "…",
    "accountId": "…", "accountName": "…", "subdomain": "…",
    "login": { "issuer": "https://login.kaboutersoft.be", "clientId": "arc_…", "clientSecret": "…" },
    "owner": { "email": "…", "sub": "…" },
    "handoffCodeHash": "<hex SHA-256 of the code in the link>",
    "handoffExpiresAt": "<ISO time, 30 minutes after the upload>"
  }
  ```

  Optionally `"instance": { "kind": "single" | "admins" | "internal",
  "channel": "stable" | "dev" }` — only for the platform's own
  installations (the bootstrapper's platform admins). `kind` is the
  backend's `ORG_CREATION` (one brewery / the admins create several / the demo, which gruitlog-backend
  does not know yet),
  `channel: "dev"` also offers development builds (`releases-dev.json`, next
  to `releases.json`). Kept in the installer's state, so every update and
  self-update keeps it; there's no setting for it in the installer itself.
  Absent: the installation keeps what it has (new: `single`, `stable`).

  Optionally `"instanceName": "wildferret"` — several installations can
  live on one Cloudflare account, each with its own Workers, databases and
  KV: the name starts every one of them (`wildferret-bff`,
  `wildferret-backend`, …; the bff's service bindings
  point at its own). Lower case letters, digits and hyphens, at most 20,
  starting with a letter. Taken only before anything exists; another name
  for an installation under way is refused (409). Absent: `gruitlog`, the
  names every installation had before — releases still name their parts
  `gruitlog-…`, and the installer maps those to the instance's names.

  `login` is `null` when the bootstrapper reuses the client this installer
  already has (it reads `state.bootstrap.login.clientId` from the KV). The
  client has the redirect URIs `https://<name>-bff.<sub>.workers.dev/callback`
  and `https://<name>-installer.<sub>.workers.dev/auth/callback`, logout URL
  `https://<name>-bff.<sub>.workers.dev`.

Paths: `GET /handoff?code=…` (the page, which posts the code to
`POST /api/handoff`), `GET /auth/login` → the provider → `GET /auth/callback`.

The first handoff imports the config into the state: the token sealed (as
"onthouden"), the client as gruitlog's login provider *and* as this page's
sign-in, the owner as admin. Then `BOOTSTRAP_CONFIG` is replaced by
`{"version":1,"imported":true}`, so the token only exists sealed in the
state. A code works once and until `handoffExpiresAt`. A later handoff (the
bootstrapper run again for the same account) refreshes the token, adds the
owner as admin and gives a new recovery code — it never replaces a login
provider the installer already has, nor anything installed.

Signing in with an account: authorization code + PKCE with the client
above; only addresses on the admin list, with `email_verified: true`.

## Behind gruitlog — by itself

Once gruitlog is installed, the installer lives at
`https://<gruitlog>/installer/`: the bff forwards it for anyone signed in to
gruitlog whose address is on the admin list (with a shared key,
`INSTALLER_INTERNAL_KEY`). Nobody has to do anything for that:

1. **Linked when the bff is deployed.** The first bff of a release that can
   forward `/installer/*` gets a service binding to this installer and the
   key — on a fresh install, or with the next update of an older one.
2. **Its own address goes off on the first visit through gruitlog.**
   *Open je gruitlog* on the installer's own address goes to
   `/login?returnTo=/installer/?naar=console`: sign in, the installer (now
   through gruitlog) switches its own workers.dev address off
   (`POST /api/public-access/close`, refused unless the request came
   through gruitlog — that request is the proof it stays reachable), then
   on to the console. Afterwards *Open je gruitlog* simply opens the console,
   and any later visit through gruitlog closes the address again if
   something switched it back on (the bootstrapper run again). A
   self-update through gruitlog leaves it off.
3. **Geavanceerd → Toegang tot de installer** switches it back on
   (`POST /api/public-access/open`) — then visits through gruitlog leave it
   on, until the next *Open je gruitlog* (which always closes it, `closable`)
   or until it's switched off there again (through gruitlog).

With the own address off and gruitlog's sign-in broken, the way back in is
the bootstrapper: *Eigen installatie* again re-uploads this installer onto
its own address with a new handoff link (and recovery code).

## Updates — the installer first

Every release carries the installer (`manifest.installer` in
gruitlog-releases). Updating to a release whose installer differs from the
running one (`INSTALLER_RELEASE`) starts with **"De installer zelf
bijwerken"**: the installer records the deployment that's live now, then
uploads the release's installer over itself — same Worker name, its own KV
(read from the Worker's settings), every secret it has re-sent unchanged.
The next step already runs on the new installer. If that upload fails,
nothing else runs and nothing changed: the old installer keeps running.
If the new installer doesn't start at all: Cloudflare dashboard → *Workers
& Pages* → *gruitlog-installer* → *Deployments* → the previous version →
*Rollback*.

With your own domain (Geavanceerd) on a bootstrapped installation, the
step after the bff adds `https://<domain>/callback` and `https://<domain>`
to the installation's client at `login.kaboutersoft.be` (`PATCH
/clients/self`, with the client's own id and secret — the workers.dev
addresses keep working).

## Automatic updates

Always on; there is no off switch, only **Uitstellen** (up to 14 days; when
it ends, updates resume by themselves). `src/auto-update.ts`,
rules in `src/auto-update-rules.ts`.

- **Cron:** the installer sets its own Cron Trigger (`*/10 * * * *`, PUT
  `…/workers/scripts/<name>/schedules`) at the end of every install
  (`verify`) and in its own update. A tick only does the cheap checks; one
  with nothing to do reads the state and writes nothing to KV.
- **Runner:** a SQLite Durable Object of the installer itself
  (`AutoUpdateRunner`, binding `AUTO_UPDATE_RUNNER`, one instance). When an
  update may start, the tick chooses the release, marks it running and
  wakes the runner; each of its alarms runs **one** step (the same
  `driveStep` as the setup page, the state in KV under the same lock) and
  sets the next alarm right away - every step its own invocation, the
  whole update a minute or two. A "retry" (its own new code not live yet):
  15 s later. While it runs, a tick is its watchdog: it wakes it again
  when it hasn't taken over yet or no step went for 5 minutes. The runner
  is not in `wrangler.jsonc` / the release's descriptor (an older installer
  and the bootstrapper refuse a Durable Object there): the installer adds
  the binding to its own upload, and the migration creating the class only
  while the script has no tag yet (`installer-v1`, read with the script's
  `migration_tag`). Without it (the bootstrapper's upload, an installer from
  before): the tick runs one step per tick until its own update brings it.
  A step by hand on the page is refused while an automatic update runs.
- **When:** 03:00-06:00 in the installation's time zone (default
  Europe/Brussels, settable on the page); the newest release in
  `releases.json` that is 3 days past `released_at` (or `"urgent": true`);
  stable channel only (dev-channel installations: by hand). Before it
  starts: nothing recorded in the last hour, asked of the backend (`GET /internal/activity`, `X-Installer-Key` =
  `INSTALLER_INTERNAL_KEY`, which the installer gives every backend that
  declares it). No binding yet, or a backend answering 404: the window only.
  Once started it runs to the end.
- **Bindings:** its own update gives the installer `BACKEND` (the
  installation's Worker by name). A fresh installer has none yet: its first
  automatic update goes by the clock only.
- **No mail** about any of this yet: the page says how it went.
- **Failure:** stop, keep the steps; the next night tries once more; a
  second failure pauses until someone presses *Opnieuw proberen*.
- **Token not remembered:** no automatic updates; the page warns.
- `GET /api/auto-update` → `{ ok, reason?, postponedUntil?, lastUpdate?, … }`
  (reason: `token`, `schedule`, `paused`, `failed`, `postponed`, `channel`,
  `notInstalled`), for the console through the bff; `POST /api/auto-update`
  `{ postponeDays | timeZone | resume }`.

## A login provider of one's own (Geavanceerd)

One OAuth client, for signing in in the browser, with the callback URL the
page shows. The client is tested with the provider before it is saved. gruitlog
binds every membership to the `(issuer, sub)` of the first login, so once it is
installed another provider or client is refused (409): nobody would be
recognised any more. A new secret or other scopes for the same client are fine.
Arcanum's installer can move an installation to another provider; that part
(`login-change.ts`) is not ported yet.

## Languages

Dutch, French and English: the page follows the browser's language, or the
NL · FR · EN picker in its header (remembered in the browser as
`gruitlog-installer-locale`, and carried as `?lang=`). The page holds only
its own language's texts and sends that language as `Accept-Language` on
every API call, so errors, step titles and step details come back in it
(the bff forwards the header at `/installer/*`). The texts are in
`src/messages/{nl,fr,en}.ts` — nl is the source; `test/messages.test.ts`
keeps the other two in step. Messages from Cloudflare or a login provider
are passed through untranslated, inside a translated sentence.

## Development

```sh
npm ci
npm test          # end-to-end against a fake Cloudflare API, a fake release and a fake login provider
npx wrangler dev  # needs a .dev.vars with INSTALLER_STATE_KEY and BOOTSTRAP_CONFIG (.dev.vars.example)
node test/make-fixture.mjs ../gruitlog-releases/dist  # after a change of the release contract
```

## License

Copyright (C) 2026 kaboutersoft.be

gruitlog is free software: you can redistribute it and/or modify it under the
terms of the GNU Affero General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version. It is distributed in the hope that it will be useful, but
WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

In short: free to use, self-host, modify, host for others and charge for
hosting or support — but if you run a modified version for users over a
network, you must offer those users its source code (AGPL §13). The app's
"Broncode" link (the `SOURCE_URL` setting of gruitlog-bff) is how an
installation points its users to that source.
