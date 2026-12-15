<div align="center">

# Strutvane Log Viewer

**Browse, search, tail and download your app's logs at `/_strutvane/logs`. One command to install, closed by default, and it reads the files Strutvane's built-in logging writes.**

[![npm](https://img.shields.io/npm/v/@strutvane/log-viewer)](https://www.npmjs.com/package/@strutvane/log-viewer)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Part of Strutvane](https://img.shields.io/badge/ecosystem-Strutvane-1f3a5f)](https://github.com/vishwajit-vm/strutvane)

</div>

> [!NOTE]
> **`0.1.0`, the first release under this name.** This package used to be `@strutvane/logs`. Since [ADR-0022](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0022-laravel-style-log-channels.md) logging itself is part of the framework (`@strutvane/framework/log`), and this package is only the viewer. See [Migrating from `@strutvane/logs`](#migrating-from-strutvanelogs).

## What it is

Laravel developers know [opcodesio/log-viewer](https://github.com/opcodesio/log-viewer): open a page, find the error. This is that page for **[Strutvane](https://github.com/vishwajit-vm/strutvane)** apps.

Logging is built into the framework, Laravel style: channels in `config/logging.ts`, settings in `.env`, files in `storage/logs/`. This package reads those files.

- **Every file, one timeline.** Both formats (`line` and `json`, even mixed after a `LOG_FORMAT` change), every rotation part (`…-2.log`), and every process: the web process, queue workers and cluster workers each write their own file (`…worker-2.log`). The viewer merges them by timestamp, so one incident reads in the order it happened.
- **Search that scales.** Filter by level, channel, text, time range, request id, route, status or tenant. Newest first, paged with an exact cursor. Files are read in fixed-size chunks, never whole, so a 10 GB log costs no more memory than a 10 KB one.
- **Live tail** of new records, and **downloads** of a day as NDJSON or CSV (formula-safe for Excel).
- **Closed by default.** Open on `localhost` while `APP_ENV=local`. Anywhere else, only for the users your gate allows, or with a token. Everyone else gets a 404, as if the page didn't exist.
- **Two ways to show it:** the built-in page at `/_strutvane/logs` (no build step), or the `<LogViewer>` React screen inside your own admin.

## Install

```bash
node strut add log-viewer
```

That's it: it installs the package and runs its installer. If you installed the package yourself (`npm install @strutvane/log-viewer`), `node strut install:log-viewer` runs the same installer (framework 0.5 or later). The installer, in one transaction (preview it with `--dry-run --diff`):

| File | Change |
|---|---|
| `config/log-viewer.ts` | Created: the viewer's settings (kept if you already have one) |
| `config/index.ts` | Lists it as `logViewer` |
| `.env`, `.env.example` | `LOG_VIEWER_ENABLED=true`, and `LOG_VIEWER_TOKEN`: 32 random bytes in `.env`, empty in `.env.example`, never printed (an existing value, even an empty one, is kept) |
| `bootstrap/providers.ts` | Registers `@strutvane/log-viewer/provider` |

Run `node strut dev` and open <http://localhost:3000/_strutvane/logs>. `node strut remove log-viewer` reverses every edit (your `config/log-viewer.ts` is kept).

If a file doesn't look like the one the skeleton ships, the installer leaves it alone and prints the one line to add yourself.

## Who can open it

| Situation | Access |
|---|---|
| `APP_ENV=local`, browser on the same machine | **Open**, for requests to `localhost`, `127.0.0.1` or `[::1]` from a known loopback address, with no trusted proxies (`TRUST_PROXY` 0) and no forwarding headers (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`). Any other or missing `Host` header gets a 404 (this blocks DNS-rebinding pages), and so does another machine, a tunnel, or an adapter that doesn't pass the socket address |
| Your gate (see below) | **Only your rule decides**: `true` opens it, anything else is a 404 |
| `LOG_VIEWER_TOKEN` (32+ characters), in the `APP_ENV`s `token.environments` lists (default `['local']`), no gate bound | `Authorization: Bearer <token>`, or sign in once in a browser at `/_strutvane/logs/login` (offered only when the `Host` is `localhost`, `127.0.0.1`, `[::1]` or your `APP_URL`'s host): an 8-hour cookie, `HttpOnly`, `SameSite=Strict`, `Path=/_strutvane/logs`, `Secure` over https. The token is never accepted in the URL (URLs end up in browser history, proxy logs and `Referer` headers). This is how you open it from Docker, WSL or a VM |
| Anything else (production with nothing set, a wrong token, a stale cookie, a cross-site request) | **Your app's own 404** |

**The token (RFC-0026, draft; these defaults are provisional until it is accepted).** Wrong tokens count: 10 a minute from one address, then `429 rate_limited` with `Retry-After` before anything more is compared. **`node strut log-viewer:token`** writes a new token to `.env` (every session and script using the old one stops at the next start; `--show` prints it, only to an interactive terminal). In Docker mode the boot logs one line with the sign-in address.

**Upgrading from 0.1:** a token of 16–31 characters still works in 0.2 with a warning at every start, and from 0.3 is refused; a token in an app without `token.environments` still works outside `APP_ENV=local` in 0.2, with a warning naming the line to add (`token: { environments: ['staging'] }`), and from 0.3 only in the listed environments. An app installed with 0.1 has an empty `LOG_VIEWER_TOKEN=`: run `node strut log-viewer:token`. 0.1's `token: env.optional('LOG_VIEWER_TOKEN')` line keeps working; the new template writes `token: { environments: ['local'] }` instead, so the secret stays out of the config tree that `node strut config:cache` writes to disk. Refusals are now the app's own 404 (0.1 answered 401, and its own plain 404), and `POST /login` from a browser through Docker works (0.1 compared `Origin` with the container's bind address and answered 403).

### The gate

Like Laravel's `Gate::define('viewLogViewer', …)`, decide in your service provider who may open it. The gate receives the signed-in user that `@strutvane/auth` resolved. Start from `platformGate()`:

```ts
// app/providers/app.provider.ts
import { type Application, ServiceProvider } from '@strutvane/framework'
import { LogViewerGateToken, platformGate } from '@strutvane/log-viewer/provider'

export class AppServiceProvider extends ServiceProvider {
  override register(app: Application): void {
    app.container.value(LogViewerGateToken, {
      // Platform users (no tenant) with the 'system.logs' permission. Without a permission
      // provider: platform users with the 'admin' role (or the roles you pass).
      authorize: platformGate(),
      // Optional: narrow what a user sees further, from the signed-in actor.
      scopeRecords: (_request, { actor }) => undefined,
      // Optional: your own audit sink (default: the framework logger).
      onAudit: (event) => audit.write(event),
    })
  }
}
```

**Why platform-only.** The log files hold every tenant's records. A tenant's own `admin` is a tenant role, so a gate that only checks a role name (`roles.includes('admin')`) would let a customer's admin read everyone's logs; `platformGate()` refuses every actor that has a `tenantId`. Grant `system.logs` only to platform roles.

**Tenant actors are always held to their tenant.** Whatever your gate allows (and in local development or with the token too), an actor with a `tenantId` sees only records whose `tenantId` is its own, in search, downloads and the live tail; it sees which days exist but not file names or sizes; and it can't clear logs. `scopeRecords(request, { actor, ip, permissions })` applies on top of that and can only narrow it. Never build a scope from a request header: the client controls it.

Only a literal `true` opens the viewer. A gate, a permission provider or a `scopeRecords` hook that throws refuses the request too (fail closed), but as a 500 `internal_error` problem that is written to the framework logger (`onError`, or the logger when you set none), never as a silent 404: a broken gate must not look like a missing viewer. Every download and clear is audited (`onAudit`, or the framework logger when you set none) with the actor, its tenant, how access was granted and whether the request was scoped.

### Settings: `config/log-viewer.ts`

```ts
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  enabled: env.boolean('LOG_VIEWER_ENABLED', true),
  path: '/_strutvane/logs',
  token: { environments: ['local'] }, // where LOG_VIEWER_TOKEN (from .env) applies
  ipAllowList: [] as string[], // e.g. ['10.0.0.0/8']; checked against the socket peer, never a forwarded header
}))
```

**`ipAllowList: []` means no IP restriction**, the same as leaving the line out, not "nobody". It never opens the viewer by itself: the gate, local mode on loopback and `LOG_VIEWER_TOKEN` still decide, and every other request gets a 404. So a fresh install opens on `localhost` in local development and stays closed in production until you bind a gate or set a token. A non-empty list narrows every mode, local included. To turn the viewer off, use `LOG_VIEWER_ENABLED=false`. (Version 0.1.0 treated the empty list as "deny everyone", which hid the viewer everywhere.)

Functions (the gate) live in code, not in this file, because `node strut config:cache` stores config as JSON. A wrong setting (a short token, an odd path, a bad IP range) stops the boot with a message naming it: a typo must never open the viewer by accident.

## Using it

The page has filters for **levels** (debug is off by default), **channel**, **search** text, **route**, **status** (`404` or `5xx`), **request id** and a **time range**; **Load older records** pages back; **Live tail** streams new records in; the **Files** list downloads a day as NDJSON or CSV; **Clear old logs** deletes files before today after you type `DELETE` (today's files and every process's newest file are never deleted).

Channels are the file channels of your `config/logging.ts` that write into `storage/logs` (`daily`, `single`, and any you add, such as `payments`).

### In your own React admin

```tsx
import { LogViewer } from '@strutvane/log-viewer/react'

export default function LogsPage() {
  return <LogViewer pageSize={100} />
}
```

`<LogViewer>` talks to the same API, so the same access rules apply. It has no look of its own: style the `lv-*` classes (or `[data-log-viewer]`) from your design. Log text is only ever rendered as text, so a log line can't become markup. Props: `basePath`, `pageSize` (at most 500), `maxRows` (records kept on screen, default 2,000), `title`, and `client` / `openTail` for tests.

`createLogViewerClient()` is the same API as a small, browser-safe client, for any other front end.

## The read API

Under the viewer path (default `/_strutvane/logs`). Errors are RFC 9457 problems (`application/problem+json`) with a stable lowercase `code`.

| Method | Path | What |
|---|---|---|
| GET | `/api/files` | Files, newest first, and `channels` |
| GET | `/api/records` | Records, newest first. `limit` (1–500, default 100), `cursor`, and the filters |
| GET | `/api/download?day=YYYY-MM-DD&format=ndjson\|csv` | One day, oldest first, every process merged |
| GET | `/api/tail` | Live tail (Server-Sent Events) |
| GET | `/api/session` | `{ mode, csrfToken }`: how you got in (`authorize`, `local`, `token`, `bearer`) and the CSRF token for `clear` and `logout` (`null` for a bearer client) |
| POST | `/api/clear` | `{"confirm":"DELETE","before":"YYYY-MM-DD"}` (platform callers only) |
| GET | `/login` | The sign-in form for token access |
| POST | `/login` | `token=…` (form) or `{"token":"…"}` (JSON): sets the session cookie and redirects to the page |
| POST | `/logout` | Ends a cookie session (`X-CSRF-Token`) |

Filters (all optional): `level` (comma-separated; `warn`, `fatal` and `trace` are accepted aliases), `channel`, `q`, `from`, `to` (ISO 8601), `route`, `status`, `requestId`, `traceId`, `tenantId`. An invalid filter is a 400 `invalid_query`, never silently ignored.

Codes: `invalid_query`, `invalid_body`, `unauthenticated`, `forbidden`, `method_not_allowed`, `payload_too_large`, `unsupported_media_type`, `rate_limited` (too many live tails), `internal_error`. A viewer you may not open answers a plain 404.

## Outside a Strutvane app

The viewer is a plain Web handler, for anything that speaks `Request`/`Response`:

```ts
import { createViewerHandler } from '@strutvane/log-viewer'

const viewer = createViewerHandler({
  dir: '/srv/app/storage/logs',
  authorize: (request) => isAdmin(request),
})

// in your server:
if (viewer.matches(request)) return viewer.fetch(request, { ip: socketAddress })
```

### Request logging adapters (deprecated)

`@strutvane/log-viewer/http`, `/node`, `/hono` and `/express` still log one line per request and mount the viewer, for apps that don't run on the Strutvane HTTP kernel. **They are deprecated:** request logging belongs in `@strutvane/framework` and will move there; until then they work as before. Without a `logger` option they write through a log manager built from `.env` (`createLogManager` from `@strutvane/framework/log`).

```ts
import { Hono } from 'hono'
import { logs } from '@strutvane/log-viewer/hono'

const app = new Hono()
app.use(logs())
```

## Package entry points

| Import | What |
|---|---|
| `@strutvane/log-viewer` | `createViewerHandler`, the read API (`readPage`, `readDayLines`, `readLinesForward`, `describeFiles`, cursors), filters, CSV and access helpers |
| `@strutvane/log-viewer/react` | `<LogViewer>`, `createLogViewerClient` (browser-safe) |
| `@strutvane/log-viewer/provider` | The app provider, `LogViewerGateToken`, `createLogViewerProvider` |
| `@strutvane/log-viewer/installer` | The installer `node strut add log-viewer` runs |
| `@strutvane/log-viewer/http`, `/node`, `/hono`, `/express` | Request-logging adapters (deprecated) |

`@strutvane/framework` is a required peer dependency (`^0.4.0 || ^0.5.0`: framework 0.4 or 0.5); `react`, `hono` and `express` are optional peers.

## Migrating from `@strutvane/logs`

| Before | Now |
|---|---|
| `import { Log, logger, report } from '@strutvane/logs'` and the rest of the logging API | `@strutvane/framework/log` (built in; nothing to install) |
| `log:tail`, `log:list`, `log:clear` | Built into the framework's `node strut` |
| `@strutvane/logs/viewer` | `@strutvane/log-viewer` (the root entry) |
| `@strutvane/logs/provider` (`config/logging.ts` `viewer`, `requests`) | `@strutvane/log-viewer/provider`, settings in `config/log-viewer.ts`, the gate in `LogViewerGateToken`. It no longer binds the logger or logs requests |
| `authorize(request)` | `authorize(request, { actor, ip })` |
| `LOGS_VIEWER_TOKEN` | `LOG_VIEWER_TOKEN` |
| `@strutvane/logs/http`, `/node`, `/hono`, `/express` | `@strutvane/log-viewer/…` (deprecated) |

## Security, in short

- **Deny by default**, the app's own 404 for anyone without access, and secrets compared in constant time. The token is accepted in a header or a POST body, never in the URL, and wrong tokens are rate-limited per address.
- **Tenant isolation**: `platformGate()` admits platform users only; any actor with a `tenantId` sees only its own tenant's records and can't clear, whatever the gate says.
- **Audited**: every download and clear goes to `onAudit` or, by default, the framework logger.
- **Log text is hostile**: the page renders it with `textContent` only under a strict CSP with a per-response nonce; the React screen renders it as text; CSV cells that could run as formulas are neutralised, including after leading spaces, no-break spaces or zero-width characters.
- **No path traversal**: file names come from the directory listing and must match the framework's log file pattern; `day`, `channel` and `cursor` are validated.
- **Records are re-redacted** on the way out, and searches match the redacted text, so a search can't guess a secret.
- **Bounded work**: pages scan at most 100,000 lines, reads go in fixed-size chunks, lines over 1 MiB are skipped unread, at most 5 live tails run at once (a slot is freed however a tail ends).
- **Clearing** needs the CSRF token, a same-origin request and `"confirm":"DELETE"`, and never deletes today's files.

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Works alone, better together

| Package | Role |
|---------|------|
| [`@strutvane/framework`](https://github.com/vishwajit-vm/strutvane-framework) | The framework, including logging (`/log`) |
| [`@strutvane/auth`](https://github.com/vishwajit-vm/strutvane-auth) | Sign-in, roles and teams: the actor your gate sees |
| [`@strutvane/ui`](https://github.com/vishwajit-vm/strutvane-ui) | The React admin `<LogViewer>` fits into |
| [`create-strutvane`](https://github.com/vishwajit-vm/create-strutvane) | Project starter (offers the log viewer, preselected) |

## Documentation

- [ADR-0022](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0022-laravel-style-log-channels.md): logging in the framework, the viewer as its own package
- [ADR-0015](https://github.com/vishwajit-vm/strutvane/blob/main/docs/adr/0015-logs-own-pipeline-per-process-files.md) and [RFC-0004](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0004-logs-package.md) (§6, the viewer)
- The ecosystem blueprint: [strutvane/docs](https://github.com/vishwajit-vm/strutvane/tree/main/docs)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). npm only (npm 11.19+). The quality gate is `npm run ci` (lint → typecheck → tests with coverage → build).

## License

[MIT](LICENSE) © 2026 The Strutvane Authors
