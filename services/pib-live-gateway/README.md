# pib-live-gateway

Live Build View gateway (PAR-21208, plan rev 6). Puts an agent's running preview on a private,
unguessable host so the task page can frame it. T1 (PAR-21269) is the core; lifecycle (T2),
the live client (T4), Caddy/systemd install (T5), audit (T8) and the plugin side (T3) follow.

No dependencies: Node 22+ standard library only. Not a pnpm workspace member on purpose
(no lockfile importer); run it from this folder.

    npm test                         # node --test; Chromium tests use LIVE_TEST_CHROMIUM (else skipped)
    node src/main.mjs init-registry  # install step: empty registry, never overwrites
    node src/main.mjs                # the systemd unit's ExecStart

## Listeners

- `127.0.0.1:41900` public, behind Caddy. Host `<32 hex>.<LIVE_HOST_SUFFIX>` picks the preview.
- `127.0.0.1:41901` admin. No bearer: every agent runs as uid `paperclip`, so same-uid is the
  boundary. Loopback peers only, Host must be the loopback address, any Origin header is refused.

| Admin route | What |
|---|---|
| `GET /health` | `{ok, registry, active, leaked, isolation, bootTime}`; `ok:false` when the registry is missing or corrupt |
| `GET /ask?domain=` | Caddy `on_demand_tls ask`: 200 only for an active preview host; anything else or any error: 403 |
| `GET /previews` | registry entries |
| `POST /previews` | `{issueId, companyId, profile, upstreamPort?}`; guards run first; 201 new host, 200 reused |
| `POST /previews/:id/token` | `{userId}` -> `{token, url, expiresAt}` |
| `POST /previews/:id/start` | `{profile: {...}}` -> spawns the child (see Lifecycle); no profile: 400 `no_profile` |
| `POST /previews/:id/run-ended` | the agent run ended; the preview stops 10 min later |
| `POST /previews/:id/stop` | verified kill; 409 with `status: leaked` when the process cannot be verified |
| `POST /previews/:id/snapshot` | `{path?, width?, height?}` -> `{name, at, bytes}`; running previews only (409); 504 on the 15 s timeout; 429 when 4 are waiting; 501 without `LIVE_CHROMIUM_PATH` |
| `GET /previews/:id/frames` | `{frames: [{name, at, bytes}]}`, oldest first |
| `GET /previews/:id/frames/:name` | the PNG |
| `POST /purge` | `{issueId}` -> `{purged}`: deletes that issue's frames (the plugin calls it on `issue.updated` to done or cancelled) |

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
the client tag (`/__live/client.js`, source in `client/live-client.js`) after `<head>`. Our cookie is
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

## Lifecycle (T2, `src/lifecycle/`, plan rev 6)

**Profile.** Always sent in the start call (the plugin reads it from the owner-set company
config); never read from the repo. Strict shape, unknown keys refused:

    {"name": "storybook", "command": ["/usr/bin/node", "node_modules/.bin/storybook", "dev", "-p", "$PORT"],
     "cwd": "/abs/worktree/ui", "env": {"STORYBOOK_DISABLE_TELEMETRY": "1"},
     "nodeEnv": "development", "limits": {"memoryMax": 1610612736, "pidsMax": 256}}

`command` is argv (no shell); `$PORT` is replaced. `name` must equal the name the preview was
registered with. A profile with `egress` set is refused: previews have no outbound network.
Prefer a real binary over a `#!/usr/bin/env` chain: the leader's cmdline must stay stable after
start (300 ms), because stop compares it.

**Env.** Built from scratch: `PATH`, `HOME` (from the gateway), `NODE_ENV`, `PORT`, plus the
profile's `env`. Names that are reserved or look like credentials (`PAPERCLIP_*`, `LIVE_*`,
`*TOKEN*`, `*SECRET*`, `*API_KEY*`, `NODE_OPTIONS`, `LD_*`, DB URLs ...) are refused.

**Ports.** 41000-41899: not held by a registry entry, not reserved by a start in flight, and
bindable on 127.0.0.1.

**Isolation: delegated cgroup.** The unit has `Delegate=yes` (T5). At boot the gateway moves
itself into `<unit cgroup>/gateway/`, then writes `+memory +pids` to the unit's
`cgroup.subtree_control`. Each preview gets `preview-<id>/` with `memory.max` (default 1.5 GiB)
and `pids.max` (default 256). The child is `/bin/sh -c 'echo $$ > <leaf>/cgroup.procs || exit 97;
exec "$@"'`, so it joins the leaf before the profile command runs (exec keeps the pid; every
grandchild starts in the leaf). If the cgroup cannot be set up at boot (read-only, controllers
not delegated), the gateway logs `cgroup_fallback` and uses `prlimit --nofile --core=0` + `nice
-n 10` instead (never `ulimit -v`/RLIMIT_AS, never RLIMIT_NPROC). Egress stays denied either
way: `IPAddressDeny` is on the unit. `LIVE_CGROUP_ROOT=off` forces the fallback.

**Stop = verified kill.** After start the gateway records the leader's pid, its `/proc/<pid>/stat`
starttime and its cmdline. Stop reads them again first:

| /proc says | cgroup mode | fallback |
|---|---|---|
| match (and the leader is in its leaf) | write `1` to the leaf's `cgroup.kill`, rmdir the leaf | SIGTERM to the process group, SIGKILL after 3 s if still a match |
| gone | empty leaf: removed, `stopped`; processes left in the leaf: `leaked` | `stopped` |
| mismatch, unreadable, missing leaf, leader not in leaf | `leaked`, alert hook, nothing killed | `leaked`, alert hook, nothing killed |

A `leaked` preview is not served, counts toward the cap of 3, and cannot be re-registered until
a person clears it. The alert hook is `opts.alert` (T8 wires the audit/notification); by default
it logs `{event: "alert", kind: "preview_leaked" | "orphan_leaf"}`.

**Boot reconcile.** Registry missing/corrupt: nothing is killed or changed; populated
`preview-*` leaves are reported as `orphan_leaf`. Otherwise every entry with a pid is verified:
match is adopted, gone becomes `exited`, anything else `leaked`. Empty leaves without a running
entry are removed; populated ones are reported, never killed.

**Auto stop.** A sweep every 30 s stops a preview 10 min after `run-ended`, or after 20 min
without a viewer (the public listener refreshes `lastViewerAt`).

Child output goes to `<LIVE_STATE_DIR>/logs/<id>.log` (0600, truncated on each start).

## Environment (EnvironmentFile, 0600)

| Var | Default |
|---|---|
| `LIVE_SIGNING_KEY` | required, 32+ chars; missing: exit 78, no port opened |
| `LIVE_SIGNING_KEY_PREVIOUS` | optional; accepted 30 min after boot (rotation = restart with both) |
| `LIVE_HOST_SUFFIX` | `live.partnersinbiz.online` |
| `LIVE_FRAME_ANCESTOR` | `https://paperclip.partnersinbiz.online` |
| `LIVE_STATE_DIR` | `/var/lib/pib-live-gateway` |
| `LIVE_PUBLIC_PORT` / `LIVE_ADMIN_PORT` | `41900` / `41901` |
| `LIVE_CGROUP_ROOT` | `auto` (own cgroup from `/proc/self/cgroup`); `off` = prlimit+nice; or an absolute path |
| `LIVE_CHROMIUM_PATH` | unset = snapshots off; absolute path to a Chromium binary |

## Snapshotter (T5, PAR-21272, `src/snapshot/`)

Frames only (no ffmpeg). One shared headless Chromium, started on the first job and closed after
5 min idle; one job at a time; 15 s per job end to end. On timeout the whole Chromium is killed
and the next job starts a fresh one. Each job uses its own browser context.

**Resolver lock.** Chromium runs with `--host-resolver-rules="MAP * 127.0.0.1:<relay>"` and the
relay as its HTTP proxy. That sends every host to the relay, IP literals included
(`127.0.0.1:<other port>`, `[::1]`, `0.0.0.0`, `localhost`, `2130706433`; checked on
chromium-1248). The relay forwards only requests for `snapshot.pib-live.invalid` while a job is
open, to `127.0.0.1:<that preview's port>` with Host rewritten. Everything else gets 403;
CONNECT is always refused; WebRTC UDP is off (`disable_non_proxied_udp`). DevTools runs over
`--remote-debugging-pipe`, never a TCP port.

**Containment.** cgroup mode: T2's wrapper writes Chromium's own pid into `snapshot/cgroup.procs`
before exec (`memory.max` 1 GiB, `pids.max` 256). Before any page loads the gateway checks the
pid is in the leaf, or kills Chromium and fails closed. Stop writes `cgroup.kill` and SIGKILLs the
process group. Fallback: `prlimit` + `nice`, never `ulimit -v`. `--no-sandbox`: the Chromium
sandbox needs user namespaces, which AppArmor blocks here; the page is our own preview, which
already runs as uid `paperclip` in the same unit.

**Retention.** Frames live in `<LIVE_STATE_DIR>/frames/<id>/` (0700/0600), at most 300 per
preview. `POST /purge` deletes an issue's frames (a job still running for it discards its
frame); a sweep at boot and every hour deletes frames older than 7 days.

## Live client (T4, PAR-21271)

`client/live-client.js` is served at `/__live/client.js` with the parent origin
(`LIVE_FRAME_ANCESTOR`) prepended. It never writes HTML and posts only to that exact origin.

- In: `pib-live:file-changed` (1 s trailing debounce, at most 1 reload per 3 s; Vite HMR is left
  alone) and `pib-live:pin-mode {on}`. Accepted only when `event.origin` equals the parent origin
  and `event.source` is `window.parent`; anything else is ignored.
- Out: `pib-live:ready`, `pib-live:changed {changed[], url}` (text hash + box per element, kept in
  sessionStorage so it also diffs across a reload; MutationObserver covers HMR) and
  `pib-live:pin {selector, rect, url, viewport}`. Every string is capped at 200 chars.
- The reload rate limit persists in `sessionStorage` (a reload destroys the page); the diff runs
  only after a 1 s quiet period, never at init, so an SPA's first render is not a change.
- Wave 1 limit: pin mode swallows `click` only; `mousedown`/`pointerdown`/`submit` still reach
  page handlers. The parent must send `pib-live:file-changed` only after `pib-live:ready`.

## Deploy (T3, PAR-21274, `deploy/`)

Artifacts only; nothing here touches production. T9a applies them as root.

| File | Installed as |
|---|---|
| `pib-live-gateway.service` | `/etc/systemd/system/` (own unit, `KillMode=control-group`, `Delegate=yes`, `MemoryMax=6G`, `TasksMax=1024`, `IPAddressDeny=any` + `IPAddressAllow=localhost`, `User=paperclip`) |
| `gateway.env.template` | `/etc/pib-live-gateway/gateway.env` (root, 0600; key names only) |
| `live.caddy` | `/etc/caddy/pib-live.caddy`, imported at the end of the Caddyfile |
| `caddyfile-global.snippet` | marked block inside the Caddyfile's global options: `on_demand_tls { ask http://127.0.0.1:41901/ask }` |
| `DNS.md` | by hand: `*.live` A record, DNS only (grey cloud), and why |

`install.sh` and `rollback.sh` are dry-run by default (`--apply` to change, `--root DIR` for a
temp tree, `--no-dns-check`). Both run `caddy validate` on a temp copy before they touch the
Caddyfile, and refuse rather than half-apply. `install.sh` ends with the DNS-only check
(`dig +short` must return the origin IP, not a Cloudflare IP). `rollback.sh` removes every path
install adds, the two marked Caddyfile blocks, and Caddy's issued `*.live` certificates; the DNS
record and the company secret are listed as manual steps. `test/deploy.test.mjs` proves dry-run
changes nothing and rollback restores the tree byte for byte.
