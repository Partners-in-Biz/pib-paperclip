# pib-live-gateway

Live Build View gateway (PAR-21208, plan rev 5). Puts an agent's running preview on a private,
unguessable host so the task page can frame it. T1 (PAR-21269) is the core; lifecycle (T2),
the live client (T4), Caddy/systemd install (T5), audit (T8) and the plugin side (T3) follow.

No dependencies: Node 22+ standard library only. Not a pnpm workspace member on purpose
(no lockfile importer); run it from this folder.

    npm test                         # node --test, about 1 s
    node src/main.mjs init-registry  # install step: empty registry, never overwrites
    node src/main.mjs                # the systemd unit's ExecStart

## Listeners

- `127.0.0.1:41900` public, behind Caddy. Host `<32 hex>.<LIVE_HOST_SUFFIX>` picks the preview.
- `127.0.0.1:41901` admin. No bearer: every agent runs as uid `paperclip`, so same-uid is the
  boundary. Loopback peers only, Host must be the loopback address, any Origin header is refused.

| Admin route | What |
|---|---|
| `GET /health` | `{ok, registry, active, bootTime}`; `ok:false` when the registry is missing or corrupt |
| `GET /ask?domain=` | Caddy `on_demand_tls ask`: 200 only for an active preview host; anything else or any error: 403 |
| `GET /previews` | registry entries |
| `POST /previews` | `{issueId, companyId, profile, upstreamPort?}`; guards run first; 201 new host, 200 reused |
| `POST /previews/:id/token` | `{userId}` -> `{token, url, expiresAt}` |
| `POST /previews/:id/stop` | marks stopped (T2 kills the process group) |

## Token -> cookie

`https://<id>.<suffix>/path?__live_token=<token>`: the gateway checks the HMAC, preview id,
30-minute lifetime, `iat >= boot` (the single-use jti store is in memory and is lost on restart)
and the jti, then answers 302 to the same URL without the token, setting
`__Host-live` (Secure, HttpOnly, SameSite=Lax, Path=/, 30 min). Every response carries
`Referrer-Policy: no-referrer`. Tokens are never logged (paths only, plus a redaction backstop).

## Headers

Upstream `X-Frame-Options` and any `frame-ancestors` are stripped; we set
`frame-ancestors <LIVE_FRAME_ANCESTOR>`, `X-Robots-Tag: noindex, nofollow` and serve
`/robots.txt` as `Disallow: /`. Upstream requests carry `Accept-Encoding: identity`; HTML gets
the client tag (`/__live/client.js`, placeholder until T4) after `<head>`. Our cookie is
stripped before the upstream and an upstream cannot set it. WebSocket upgrades need
`Origin: https://<that preview host>` and a valid session.

## Upstream rewrites (plan rev 6)

These run only after the request passed the session check (and, for upgrades, the exact
Origin check). An unauthenticated or refused request never opens an upstream connection.

- `Host: 127.0.0.1:<child port>` on every proxied request. Storybook and Vite answer
  `403 Invalid host` to `*.live...`. The public host goes in `X-Forwarded-Host`.
- `Origin`: on upgrades the gateway first requires `Origin: https://<that preview host>`,
  then sends `Origin: http://127.0.0.1:<child port>` upstream (Vite/Storybook HMR check it).
  HTTP requests with the same public Origin get the same rewrite; other Origins pass unchanged.
- `Location` / `Content-Location` that point at `127.0.0.1`, `localhost` or `[::1]` on the
  child port (absolute or `//`-relative) become `https://<preview host>/...`. Relative values
  and other hosts or ports pass unchanged.

## Egress: loopback only

The gateway makes no outbound calls except to `127.0.0.1:<child port>` (one HTTP call site,
one WebSocket call site, both in `src/proxy.mjs`). `test/egress.test.mjs` fails on any other
network import, `fetch`, or a call site that does not name `127.0.0.1`. The systemd unit (T5)
also denies all other egress.

## Guards (no queue)

MemAvailable < 3 GB (or unreadable): refused. 3 active previews: the 4th is refused with a
message. 10 new hosts per rolling week (Let's Encrypt): refused; reusing an issue's host is free.

## Environment (EnvironmentFile, 0600)

| Var | Default |
|---|---|
| `LIVE_SIGNING_KEY` | required, 32+ chars; missing: exit 78, no port opened |
| `LIVE_SIGNING_KEY_PREVIOUS` | optional; accepted 30 min after boot (rotation = restart with both) |
| `LIVE_HOST_SUFFIX` | `live.partnersinbiz.online` |
| `LIVE_FRAME_ANCESTOR` | `https://paperclip.partnersinbiz.online` |
| `LIVE_STATE_DIR` | `/var/lib/pib-live-gateway` |
| `LIVE_PUBLIC_PORT` / `LIVE_ADMIN_PORT` | `41900` / `41901` |
