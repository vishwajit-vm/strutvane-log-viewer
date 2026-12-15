---
"@strutvane/log-viewer": minor
---

`LOG_VIEWER_TOKEN` per RFC-0026 (draft: provisional defaults pending its acceptance), and the Docker sign-in fix (D-10).

- **Fix (D-10):** a browser sign-in through Docker (`POST /_strutvane/logs/login`) answered 403 "cross-origin request": `Origin` was compared with the request URL, which carries the container's bind address (`0.0.0.0`). Same-origin checks (login, clear, logout) now compare `Origin` with the `Host` header the browser used or `APP_URL`; `Sec-Fetch-Site` must be `same-origin` or `none`.
- **The installer generates the token** (32 random bytes, `.env` only; an existing value, even empty, is kept). `node strut log-viewer:token` writes a new one (`--show` prints it to an interactive terminal only). The provider reads it, `APP_ENV`, `APP_URL` and `TRUST_PROXY` through `app.env()` (the process environment over `.env`).
- **Refusals are the app's own 404** (0.1 answered 401, and its own plain-text 404): `ViewerHandler.serve()` returns `undefined` for them, the provider lets the request through to the app. `fetch()` keeps a plain 404 for the standalone adapters. Wrong tokens are rate-limited: 10 a minute per address, then `429 rate_limited` with `Retry-After`.
- **Token rules:** `token.environments` in `config/log-viewer.ts` (template: `['local']`). Grace for 0.2 only, with a warning at every start: a 16–31 character token still works, and an app without `token.environments` still accepts the token outside `APP_ENV=local`. From 0.3 both are refused. A bound gate ignores the token and hides the form; the form is offered only on loopback or `APP_URL` hosts.
- **Sessions:** the cookie is now signed with a key derived from the token and carries a per-sign-in nonce; each session has its own CSRF token (`GET /api/session` returns `{ mode, csrfToken }`, `null` for bearer clients), and `POST /logout` ends it. 0.1 cookies stop working (sign in again).
- **Local mode aligned with the inspector:** an unknown peer address, a missing `Host`, forwarding headers (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`) and trusted proxies (`TRUST_PROXY`) close it. 0.1 admitted an unknown peer on the `Host` check alone.
- Cross-site browser requests are refused on every route, reads included.
- **Removed exports** (the 0.1 cookie format): `sessionValue`, `verifySession`. New: `localAdmits`, `isForwarded`, `isCrossSite`, `trustedProxyCount`, `FORWARDING_HEADERS`, `GRACE_MIN_TOKEN_LENGTH`, `TOOL`, `TokenPolicy`; `MIN_TOKEN_LENGTH` is now 32. `ViewerOptions` gains `tokenEnvironments`, `appUrl`, `trustedProxies`, `onWarn`.
- Docker mode: the boot logs one line with the sign-in address (never the token), or a warning naming `node strut log-viewer:token`.
