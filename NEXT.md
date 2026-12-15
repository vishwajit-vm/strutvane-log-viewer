# NEXT: log-viewer v2 (`v2/log-viewer`)

## `feat/access-token` (2026-12-15, agent for the account A coordinator): 0.2.0, RFC-0026 + D-10, PR open, not merged

Depends on RFC-0026 acceptance (hub PR #60, draft); defaults are provisional.
- **D-10 root cause:** `crossOrigin()` compared `Origin` with `new URL(request.url).origin`, which in Docker is `http://0.0.0.0:<port>` (the framework builds the URL from the bind address), so every browser `POST /login` got 403. Now `sameOrigin()` compares with the `Host` header or `APP_URL`. Regression tests: `test/provider.test.ts` (through the real hook) and `test/token-access.test.ts`.
- **Done:** shared `src/token/*` (same files as the inspector's), `src/viewer/access.ts` rewritten (decision order of RFC-0026 §4, local mode aligned with the inspector: unknown peer, missing Host, forwarding headers, TRUST_PROXY close it), handler `serve()` (undefined = app's 404), `/logout`, `/api/session` `{mode, csrfToken}`, session-derived CSRF, failure limiter 429, provider via `app.env()`, Docker boot line, installer `secret: true`, new config template, `log-viewer:token` command, README, changeset (minor).
- **Grace (0.2 only, warns):** 16–31 character tokens; token outside local without `token.environments`.
- **Tests changed:** existing viewer tests go through `test/helpers.ts` `createViewerHandler` (adds `Host` and the loopback peer, as a real server delivers); 401 expectations became the app's 404.
- **Security review (2026-12-15, security-reviewer agent):** no critical/high. Fixed before the PR: no environments grace in production (a generated or rotated token in a copied `.env` must not open every tenant's logs), `Secure` also when `APP_URL` is https, limiter keys IPv6 by /64 plus a global ceiling, `GET /login` refuses cross-site navigations, client-address docs corrected (with `TRUST_PROXY` it comes from the proxies' headers), the rotation command's wording and shell-environment warning, `autocomplete="off"` on the token field, a warning for a token written in `config/log-viewer.ts`. RFC wording to amend: see the inspector's NEXT.md (same points).
- **How to verify:** `npm ci`, `npm run ci`; Docker proof in `packages/_work/_acceptance/ACCEPTANCE-2026-12-15-tokens.md`.


## 2026-12-13: 0.1.1 acceptance fix (`fix/acceptance-1213`)

- N-04 / D-10: the installer's `ipAllowList: []` hid the viewer everywhere (local, token, gate). Rule
  now: an empty list is "no IP restriction" (handler and provider `pickAccess`; an empty list never
  replaces a real one). Production stays closed: gate, local loopback or token still decide.
- D-10's suspected `catch { notFound() }`: the root cause was the empty list (checked before every
  other rule), not a framework-0.5 incompatibility. Still, internal failures (throwing gate,
  permission provider, `scopeRecords`, `onAudit`, unexpected errors) are now reported through the
  new `onError` option (provider: `errorsToLogger`, framework logger) and a throwing gate/scope
  answers 500 `internal_error` instead of a silent 404. `AccessDecision` gains `failed`.
- Tests: the installer's real `CONFIG_TEMPLATE` evaluated with the framework `Env` and booted on
  framework 0.5.2 (dev dep bumped from 0.5.0): local loopback 200, Docker-style token 200, production
  closed, platform admin through `platformGate()` 200, member/anonymous 404.
- Gate `npm run ci` exit 0 (1x, agent-reported): 11 files, 297 tests, coverage 95.65/93.48/93/97.3.
- Next: coordinator gate 3x, merge the PR, release 0.1.1.

## 2026-12-13: framework 0.4 or 0.5 (`release/0.1.0`, PR #4)

- Framework 0.5.0 is on npm `latest`, so the package now accepts both lines: peer and
  `strutvane.compat` `^0.4.0 || ^0.5.0`, dev `@strutvane/framework` `0.5.0` (tests run on the newest
  line). CHANGELOG 0.1.0, README and CLAUDE.md say so. Version stays `0.1.0`, no changeset.
- One test change: `test/installer.test.ts` checked that `strutvane.compat` is a single `^0.x.y`
  range; it now accepts one or more `^0.x.y` ranges joined by `||` (the check that compat equals the
  framework peer range is unchanged). No source change: 0.5.0's changes (admin screens, the CSRF
  Origin check on API writes, `install:<name>`, `app.navigation.add()` before boot) don't touch the
  `http.onRequest` hook, `LogManagerToken` or the devkit APIs the viewer uses.
- README: dynamic npm badge instead of the static "pre-release" one; `node strut install:log-viewer`
  mentioned for a package installed by hand (framework 0.5 or later). CLAUDE.md no longer says the
  framework is missing from npm.
- Lockfile resolves only from the npm registry; `npm audit --omit=dev --audit-level=high`: 0.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 11 files, 289 tests, coverage 95.67–95.74 /
  93.7–93.77 / 92.88 / 97.27 (an earlier run, before the test change, failed only on that check).
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-12: framework 0.4 support for the 0.1.0 release (`release/0.1.0`, PR #4)

- First fast-forwarded this worktree to the remote `release/0.1.0` (d21a0c9, the 2026-12-06
  framework 0.3.1 work below), which it was missing.
- `@strutvane/framework`: peer and `strutvane.compat` `^0.4.0` (framework 0.4's CLI refuses add-ons
  whose `compat` doesn't accept 0.4: `incompatible_package`, exit 7), dev dependency exactly `0.4.2`
  (npm `latest`). Lockfile regenerated with `npm install`. README, CLAUDE.md and the 0.1.0 CHANGELOG
  bullet say the same.
- No code or test change was needed: `./log`, `/core`, `/contracts`, `/devkit`, `/provider` and the
  root entry still export everything the viewer uses; `tsc` and the 289 tests pass unchanged (the
  installer test already checks that `compat` equals the peer range).
- Synced files refreshed from strutvane-tooling `origin/main` (5c2946e) with `sync.mjs --repo logs`
  (the manifest target is still named `logs`): `.npmrc`, `.github/workflows/ci.yml` (the
  `integration` job; no `test:integration` here, so it passes without running anything),
  `.github/workflows/release.yml` and `.github/scripts/publish-if-new.mjs` (decision #131: `-next`
  versions go to `latest`, and `latest` never moves backwards, pre-releases included). 0.1.0 is
  a plain version, so its dist-tag is `latest` either way.
- Then `release.yml` and `publish-if-new.mjs` re-synced from tooling `main` b6aff20 (tooling#10:
  never stage a 0.0.0 placeholder or a main with pending changesets; cd18b16). The new script's
  own functions give this repo: version 0.1.0, no pending changesets, tag `latest`, so the release
  run still stages 0.1.0. No Docker-backed tests in this repo.
- Version: **0.1.0** in package.json with its CHANGELOG entry; no pending changeset.
  **`RELEASE_ENABLED` is `true` here**: merging PR #4 runs the release workflow and stages 0.1.0.
- **Gate 2026-12-12** (Windows, Node 24, npm 11.19): `npm ci` then `npm run ci`, 3 runs in a row,
  all exit 0: 11 files, 289 passed each; coverage (stmts/branches/funcs/lines) 95.67/93.62/92.88/97.27,
  95.67/93.62/92.88/97.27, 95.67/93.7/92.88/97.27. `check-code-rules`, `check-deps`, `check-package`
  OK. publint/attw left to CI.
- Left: the npm trusted publisher for `@strutvane/log-viewer` (the lead), then the lead merges PR #4.
  The tooling manifest target and the local folder are still called `logs`.

## 2026-12-06: framework 0.3 (plan item 0.4-6, decision #141)

- `@strutvane/framework` dev `0.3.1` (npm `latest`), peer and `strutvane.compat` `^0.3.0` (README,
  CLAUDE.md too). Framework 0.3.1 publishes `./log` (checked in its `exports`), and every symbol the
  viewer imports from it typechecks. No source change was needed. The lockfile's own version (still
  `0.1.0-next.0`) is now `0.1.0`. Version stays `0.1.0`.
- One test pinned the compat range to `^0.2.`: `test/installer.test.ts` now checks that `compat` is a
  `^0.N.M` range equal to the framework peer range. Example URLs use the apps' `/api` prefix
  (`src/http/core.ts` TSDoc, a pass-through case in `test/provider.test.ts`).
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 11 files, 289 tests, coverage 95.67 /
  93.62-93.7 / 92.88 / 97.27.
- **`RELEASE_ENABLED` is already `true` on this repo:** merging the PR runs the release workflow, so set
  up the npm trusted publisher for `@strutvane/log-viewer` first. Not merged.

## 2026-12-02: release preparation for `0.1.0` (plain 0.x)

- Merged `origin/chore/copyright-holder` (decision #136: copyright holder, TRADEMARKS.md).
- `@strutvane/framework` is a dev dependency again (`0.2.0-next.6`, npm `latest`, the first with `./log`);
  peer and `strutvane.compat` `^0.2.0-next.6`. So plain `npm ci && npm run ci` works: no local
  framework tarball overlay any more. The range does not accept framework 0.3.x: widen it (and re-test)
  once 0.3.0 is out.
- Changesets pre mode exited. First release under this name: **0.1.0** (decision: unreleased add-ons
  start at 0.1.0; the never-published `0.2.0-next.0` entry is folded into 0.1.0). CHANGELOG keeps the
  old `@strutvane/logs@0.1.0-next.0` entry below.
- README status updated; example credentials in tests carry `// trufflehog:ignore`.
- Plain `npm ci` then `npm run ci` 3x in a row (no framework overlay), all exit 0: 11 files, 289 tests, coverage 95.67 / 93.7 / 92.88 / 97.27.
- PR to `main` from the single-commit branch `release/0.1.0`; not merged (the lead merges after the npm
  trusted publisher for `@strutvane/log-viewer` is set).

## 2026-11-27: tenant isolation and access hardening (committed in d1139fe)

Paused 2026-11-27 at the coordinator's request: all work below is complete and saved; no test run or container is active.

Left as uncommitted files on purpose (the project lead's instruction for the day: no commit, no
push; the active git identity was not the personal one). Commit them with the personal identity.

### Done
- **Platform-only gate.** `platformGate()` (root entry and `/provider`): refuses anonymous callers
  and every actor with a `tenantId`; a platform actor needs `system.logs` from the app's
  PermissionProvider (`LOG_VIEWER_PERMISSION`), or the platform `admin` role when none is bound.
  The provider now hands `PermissionProviderToken` to the gate (`ViewerAuthContext.permissions`).
  Installer template, README, provider/handler/index docs use it instead of `roles.includes('admin')`.
- **Tenant isolation in the handler**, independent of the gate and of `scopeRecords`: an actor with
  a `tenantId` (an empty string counts) reads only records whose `tenantId` is its own (records,
  download, tail), sees days instead of file names, and gets 403 on `clear`.
  `scopeRecords(request, { actor, ip, permissions })` now gets the caller and can only narrow
  (AND-ed after the tenant filter). The `x-tenant` header example is gone from the tests.
- **Token only in a header or a POST body.** `?token=` is ignored everywhere. New `GET /login`
  (form, CSP `form-action 'self'`, no script) and `POST /login` (form or JSON body, 4 KB cap,
  same-origin checks); an unauthenticated page GET shows the form (401). `decideAccess`'s 4th
  parameter is now the posted login token; the 5th is `{ actor, permissions }`.
- **Audit by default.** Audit events carry `actorId`, `tenantId`, `mode`, `scoped`, `format`; the
  provider writes them to the framework logger (`auditToLogger(LoggerToken)`, `info` for a
  download, `warn` for a clear) unless the app sets `onAudit`.
- **CSV formula guard** also catches leading whitespace (spaces, NBSP, U+202F, U+2000 block,
  U+3000, BOM, zero-width) before `=` `+` `-` `@`, and the full-width triggers.
- **Lockfile and install scripts:** `npm ci` failed on this branch (lockfile without the now
  published framework peer, and esbuild's install scripts not approved). `package.json` got the
  same `allowScripts` as auth/ui/health/redis, and `package-lock.json` was regenerated with
  `npm install` (framework peer 0.2.0-next.2 from npm).
- `.github/ISSUE_TEMPLATE/feature_request.yml` reformatted (Biome failed on it).
- Changeset `.changeset/platform-only-gate.md` (minor, lists the one breaking change).

### Results (re-run by this session, Windows, Node 24.21, npm 11.19)
- `npm ci` + overlay + `npm run ci` **3× green in a row**: 289 tests / 11 files each run;
  coverage 95.67 / 93.62-93.7 / 92.88 / 97.27 (stmts / branches / funcs / lines).
- New tests: `test/viewer-tenancy.test.ts` (the matrix: platform admin, tenant-A admin, tenant-A
  user, anonymous × records, download, tail, files, clear, over two tenants plus platform records
  and look-alike tenant ids; under `platformGate()`, a role-only gate, an allow-all gate,
  `scopeRecords` variants and the bearer token; PermissionProvider allow/deny/throw), 
  `test/csv.test.ts` (formula cells as a class, with a property test), login-route and provider
  tests (permissions handed to the gate, default audit to the logger, app hook replaces it).

### Failures / caveats
- The published framework (0.2.0-next.2) has **no `./log` subpath**, so the gate runs on a local
  framework build: `npm ci`, then `npm install --no-save --ignore-scripts <tgz>` of a framework
  build that has `src/logging` (its `dist` matches the `v2/app-runtime` worktree build,
  version 0.2.0-next.2). Plain `npm ci`
  alone gives a tree whose typecheck fails until the framework ships `./log`.
- Not run: publint/attw/check scripts, a `security-reviewer` pass on this diff, the installer e2e.

### Next
1. Commit these files (personal identity) on `v2/log-viewer`, with the changeset.
2. When the framework release with `./log` is on npm: bump the peer/dev range if needed,
   `npm install`, then plain `npm ci && npm run ci` 3×.
3. Ask `@strutvane/auth` to ship a `system.logs` permission (or document granting it) for platform
   roles; check its actor for platform users has no `tenantId`.
4. Items 2-4 below still stand.

## Done
- **Tooling** (`b3c62e0`): synced from strutvane-tooling, npm only (`.npmrc`, `devEngines`), pnpm
  files and the retired `workspace-packages.mjs` removed.
- **Code** (`f18f158`):
  - Removed the pipeline (now `@strutvane/framework/log`, branch `v2/logging` f3e28b8): config,
    channels, levels, formats, redaction, queue, sinks, transports, files, shutdown, SSRF client,
    `log:*` commands, and their tests.
  - Viewer kept, imports only the framework's public subpaths. Root entry = the viewer.
  - Read API: downloads merge processes and rotation parts by time (`readDayLines`, bounded
    `readLinesForward`); `?channel=` filter on records, files, downloads and tail (channel names in
    `/api/files`); lowercase problem `code` on every error; `authorize(request, { actor, ip })`;
    `LOG_VIEWER_TOKEN` (was `LOGS_VIEWER_TOKEN`), cookie `sv_log_viewer_session`; HTML page gets a
    channel select (and its level-count bug for 8 levels is fixed).
  - Provider for the framework 0.2 Application: `http.onRequest` (`logViewer.serve`, after
    `auth.identity`), `LogManagerToken` for dir and channels, `config('logViewer')`,
    `LogViewerGateToken`. No logger binding, no request logging.
  - Installer (`strutvane.installer` → `./dist/installer.mjs`): `config/log-viewer.ts`,
    `config/index.ts`, `.env` keys, `bootstrap/providers.ts` (own reversible patch; devkit
    `registerProvider` only for `strutvane.config.ts` apps).
  - `./react`: `<LogViewer>` + `createLogViewerClient` (browser-safe).
  - Request-logging adapters kept, deprecated (README), default logger = `createLogManager` from
    `.env` with shutdown drain.
- **Version** (`e21e534`): `0.2.0-next.0` via `changeset version` (pre `next`) from the 0.1.0 base;
  the old pipeline changesets dropped (they ship in the framework).
- **Docs**: README (users), CLAUDE.md, CHANGELOG, RELEASE-READINESS.md rows, this file.

## How it was verified
- Framework: `v2/logging` f3e28b8 packed in a scratchpad worktree (`npm ci && npx tsdown && npm pack`),
  installed with `npm install --no-save --ignore-scripts <tgz>`; lockfile generated without the
  framework (it is not on npm), so `npm ci` fails until it is.
- `npm run ci` 3× green in a row at `e21e534` (Windows, Node 24.21): 163 tests / 9 files, coverage
  95.73/93.96/92.82/97.35 *(agent-reported)*.
- `check-code-rules.mjs`, `check-deps.mjs`, `check-package.mjs` (45 files), `publint --strict`
  0.3.25, `attw --profile esm-only` 0.18.5, `npm audit --omit=dev` (0).

## Next
1. After `@strutvane/framework` 0.2.0-next.0 is on npm: `npm install`, commit the lockfile, then
   `npm ci && npm run ci` 3×.
2. Installer e2e in a real skeleton app: `node strut add log-viewer`, boot, open the page, then
   `node strut remove log-viewer` (R6). Check the framework's CSRF check lets the page's
   same-origin `POST /api/clear` through (it should: same-origin requests pass `verifyCsrf`).
3. R3: a written threat model and a `security-reviewer` pass.
4. Hub follow-ups (not this repo): tooling manifest target `logs` → rename when the local folder is
   renamed; docs-site page; catalogue data.

## Decisions for the project lead
- **Request logging:** the framework 0.2 has none, so the adapters stay here, deprecated. Proposal:
  add request logging to the framework (middleware on the HTTP kernel) and drop the adapters here.
- **Env name:** `LOG_VIEWER_TOKEN` replaces `LOGS_VIEWER_TOKEN` (no fallback, nothing is published).
- **Gate:** a container token (`LogViewerGateToken`), because the framework has no ability registry
  (`Gate::define`) yet; switch to a framework gate when one exists.
- **Installer target:** the framework devkit's `registerProvider` edits `strutvane.config.ts`, but the
  v2 skeleton lists providers in `bootstrap/providers.ts`. This package patches that file itself;
  the devkit should learn it (then remove `src/install/patch.ts`'s provider half).
- **Manifest block:** `strutvane` = `id`, `name`, `description`, `category`, `tags`, `compat`,
  `installer`, `docs` (blueprint §3.3); no schema exists yet to check it against.
