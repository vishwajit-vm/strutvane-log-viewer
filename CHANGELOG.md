# @strutvane/log-viewer

Formerly `@strutvane/logs` (last published as `@strutvane/logs@0.1.0-next.0`, below): renamed for its first release, 0.1.0, when the logging pipeline moved into `@strutvane/framework` (ADR-0022).

## 0.1.4

### Patch Changes

- c34fbbe: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.3

### Patch Changes

- 8afc6f4: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.1.2

### Patch Changes

- baa51eb: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.4.0 || ^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.1

### Patch Changes

- Fix the viewer answering 404 everywhere after `node strut add log-viewer` (acceptance N-04 / D-10). The installer writes `ipAllowList: []`, and 0.1.0 read an empty list as "deny everyone", which hid the viewer in local mode, with the token and for the app's gate alike. An empty list now means "no IP restriction", the same as leaving it out: the gate, local mode on loopback and `LOG_VIEWER_TOKEN` still decide, so production stays closed by default. An empty list never replaces a real one set elsewhere.
  
  Internal failures are no longer silent 404s: a gate, permission provider or `scopeRecords` hook that throws still refuses the request (fail closed), but answers 500 `internal_error` and is reported through the new `onError` option, which the provider wires to the framework logger (`errorsToLogger`). A throwing `onAudit` hook is reported the same way. `AccessDecision` gains a `failed` variant. Tested against `@strutvane/framework` 0.5.2.

## 0.1.0

### Minor Changes

- d1139fe: Tenant isolation and a platform-only default gate.
  
  - New `platformGate()` (from the root entry and `/provider`): admits only platform actors (no
    `tenantId`) that hold the `system.logs` permission through the app's PermissionProvider, or,
    without one, a platform `admin` role. The installer template and the README now use it instead of
    a role-name check, which also matched a tenant's own `admin`.
  - An actor with a `tenantId` now always sees only its own tenant's records (records, downloads,
    live tail), sees days instead of file names, and can't clear logs, whatever the gate returned and
    whether or not `scopeRecords` is configured.
  - `scopeRecords(request, { actor, ip, permissions })` now receives the caller; it can only narrow
    the tenant scope.
  - **Breaking:** the viewer token is no longer accepted in `?token=`. Browsers sign in through the
    form at `<basePath>/login` (`POST`, form or JSON body); API clients keep using
    `Authorization: Bearer`. `decideAccess`'s fourth parameter is now the posted login token.
  - Downloads and clears are audited by default through the framework logger when the app sets no
    `onAudit`; audit events now carry `actorId`, `tenantId`, `mode`, `scoped` and the download
    `format`.
  - CSV downloads also neutralise formula cells that start with whitespace (spaces, no-break spaces,
    zero-width characters) or full-width trigger characters.
- e21e534: **v2 (breaking): `@strutvane/logs` becomes `@strutvane/log-viewer`, the UI and read API only, on top of the framework's built-in logging (ADR-0022).**
  
  - **Removed (now in `@strutvane/framework/log`):** the whole logging pipeline: `Log`, `logger`, `report`, channels and `config/logging`, levels, the `line` and `json` formats, redaction, the queue, sinks, transports (file, console, Slack), file naming and retention, shutdown flushing, and the `log:tail`, `log:list` and `log:clear` commands (`./commands`). Import them from `@strutvane/framework/log`.
  - **The root entry is the viewer** (was `./viewer`): `createViewerHandler`, the read API (`readPage`, `readDayLines`, `readLinesForward`, `describeFiles`, cursors), filters, CSV and access helpers.
  - **Read API:** downloads now merge every writer process and rotation part by timestamp, oldest first (pages already did, newest first); forward reads are bounded (one chunk plus one line per process, lines over 1 MiB skipped); a new `channel` filter (`?channel=payments`) on records, files, downloads and the live tail, with the channel names in `/api/files`; every error answer carries a lowercase `snake_case` problem `code` (`invalid_query`, `invalid_body`, `unauthenticated`, `forbidden`, `method_not_allowed`, `payload_too_large`, `unsupported_media_type`, `rate_limited`, `internal_error`; RFC-0003).
  - **Access (closed by default):** `authorize(request, { actor, ip })` receives the signed-in actor, so the app's gate can decide by role. The token variable is now `LOG_VIEWER_TOKEN` (was `LOGS_VIEWER_TOKEN`) and the session cookie `sv_log_viewer_session`. In `APP_ENV=local` a request that is not from loopback (Docker, WSL, a VM) can still open the viewer with the token.
  - **New `@strutvane/log-viewer/react`:** the `<LogViewer>` React 19 screen (levels, channel, text, time range and request-id filters; paging with caps; live tail; downloads) and `createLogViewerClient` for the read API. Browser-safe; log text only ever renders as text.
  - **New provider** (`@strutvane/log-viewer/provider`, for the framework 0.2 Application): serves the viewer through `http.onRequest` after `auth.identity`, reads the log directory and file channels from `LogManagerToken`, settings from `config/log-viewer.ts` (`logViewer` key), and the gate from `LogViewerGateToken`. It no longer binds a logger or writes request logs.
  - **New installer** (`node strut add log-viewer`, declared as `strutvane.installer`): writes `config/log-viewer.ts`, lists it in `config/index.ts`, adds `LOG_VIEWER_ENABLED` and an empty `LOG_VIEWER_TOKEN` to `.env` and `.env.example`, and registers the provider in `bootstrap/providers.ts`; idempotent and reversible.
  - **Deprecated:** the request-logging adapters (`./http`, `./node`, `./hono`, `./express`). Request logging belongs in the framework; they stay until it ships there. Without a `logger` they now log through a log manager built from `.env`.
  - **Packaging:** `@strutvane/framework` is a required peer (and dev) dependency; React 19, Hono and Express are optional peers; Node `>=24.3`; built and published with npm.

### Patch Changes

- First plain 0.x release under the new name (no `-next` tag). `@strutvane/framework` is now a peer at `^0.4.0 || ^0.5.0` (also `strutvane.compat`, so the 0.4 and 0.5 CLIs accept the package: it works with framework 0.4 or 0.5) and a dev dependency at `0.5.0`, the version npm serves as `latest`; it publishes the `./log` subpath the viewer builds on, so a plain `npm ci` builds and tests it.

## 0.1.0-next.0

### Minor Changes

- First implementation of `@strutvane/logs` (RFC-0004, ADR-0015): the zero-config `log` and `createLogger` with a non-blocking, bounded pipeline, redaction before storage, daily size-capped files with retention and per-process files, stderr fallback and shutdown flush; request logging for Web handlers (`/http`), `node:http` (`/node`), Hono (`/hono`) and Express (`/express`); and the secured built-in viewer (`/viewer`) with search, live tail, download and CSRF-protected clearing; and `@strutvane/logs/provider` for Strutvane apps (binds `LoggerToken`, request logging and the viewer through core hooks, settings from `config/logging.ts`).
