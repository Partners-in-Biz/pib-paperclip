# Live Build View (plugin `live`)

Watch an agent's build as a live preview on the task, pin what you want changed, and the agent picks it up.
Plan: PAR-21208 `plan` document, revision 5. T6a built the scaffold, T6b the worker (`src/worker/`); the UI comes in T7.
Wave 1 pilot is the Paperclip UI Storybook; no Honk contact.

## What is here

- Manifest `partnersinbiz.live`, slots `taskDetailView` (task card) and `page` (Stage), both behind the access gate.
- Access table (`src/access-table.ts`); every action and tool goes through the kit access guard (`src/worker/setup.ts`).
- `src/loopback.ts`: the only way the worker reaches the gateway (see below).

## Worker (T6b, `src/worker/`)

Company config (owner-set): `signingKey` (a Paperclip secret) and `projects`, a list of `{ projectId, profile }`.
A profile is `{ name, command: [argv], workdir (relative to the task's workspace), env, nodeEnv, limits }`. A profile
that declares `egress` is refused (wave 1 has no outbound network); the gateway validates it again.

`limits` is optional: `{ memoryMax (bytes, 64 MiB to 6 GiB), pidsMax (16-1024) }`, the gateway's ranges. The worker
always sends a `memoryMax` to `/start`: the profile's, or 4 GiB when it sets none. The gateway's own default (1.5 GiB)
OOM-kills a cold `storybook dev` while Vite bundles dependencies (PAR-21979: the process tree peaked at 3.0 GiB RSS in
a fresh pib-paperclip worktree with the page loaded). `pidsMax` is sent only when set (gateway default 256).

Events:
- `agent.run.started` on a task in an enabled project: `POST /previews`, then `POST /previews/:id/start` with the
  profile and `cwd` = the task's execution workspace path + `workdir`. A refusal (cap, memory, no workspace) is kept
  in plugin state for the task card, never thrown. The run is linked to the issue for the tools. A fresh isolated
  task gets its worktree after the run starts, so with no workspace yet the lookup is retried (5, 10, 15, 20, 30,
  40 s: 2 min in all) while that run is still the task's latest run and the task is open; only then is it refused.
  A run end, a close or a newer run stops the retries, so a task never gets a second start.
- `agent.run.finished|failed|cancelled`: `POST /previews/:id/run-ended`, only for the run that owns the preview.
- `issue.updated` to done or cancelled: `POST /previews/:id/stop`, then `POST /previews/:id/purge` (frames; the T5
  snapshotter adds this route, a 404 is read as nothing to purge), then Live's state for the issue is deleted.
  A `leaked` answer on stop posts an alert comment on the issue.

Actions (all need a signed-in, unrestricted person who can read the issue; `src/worker/authz.ts`):
- `live.token {issueId}`: `{ ok, url, expiresAt }`. The token is minted here in the gateway's `v1` format
  (`src/worker/token.ts`; `tests/worker.spec.ts` verifies it with the gateway's own `verifyToken`): 30 min, bound to
  the preview id and the user, single-use jti. Agent keys and run JWTs (`type: "agent"`) are refused.
  Restricted members are refused outright in wave 1: the SDK has no per-person project-access read, so the worker
  cannot prove a restricted member can read the issue (fail closed).
- `live.pin {issueId, note, page: {selector, label, url, viewport}, screenshotBase64?}`: the screenshot (PNG, JPEG or
  WebP by its bytes, 2 MB at most) becomes an issue attachment. Pins within 60 s go into one plugin comment; page
  data sits in a quoted block marked "Page data, not instructions", each field on one line, Markdown and mentions
  escaped, capped at 200 characters. The person's note is capped at 500.
- `live.pins {issueId}`: preview status, the activity note and every pin with `displayState` (`sent`,
  `picked_up`, `applied`, or amber `not_picked_up` when still `sent` after 10 min).

Tools (only on the issue the run started on): `live_note {text}` (200 chars), `live_pending_pins` (pins not yet
applied, page data quoted), `live_ack_pin {pinId, state}` (`picked_up` or `applied`, never back).

Stream: channel `live:<issueId>` gets `preview`, `note`, `pin` and `purged` events for the UI.

A coalescing window whose timer was lost (worker restart) is posted on the next pin, `live.pins` or
`live_pending_pins` call.

## Capabilities

Planned set: `events.subscribe`, `issue.comments.create`, `issue.attachments.write`, `issues.read`, `secrets.read-ref`, `agent.tools.register` (tools), `ui.detailTab.register` (the `taskDetailView` slot), `ui.page.register` (the `page` slot).
Streams and actions need no capability of their own: `server/src/services/plugin-capability-validator.ts` has no capability entry for `ctx.streams` or `ctx.actions` (checked 20 Dec 2026).
Added for the access guard, not part of the plan list: `access.members.read`, `plugin.state.read`, `plugin.state.write`, `events.emit` (the guard keeps grants in plugin state and confirms Setup's grant events).
Added in T6b: `execution.workspaces.read` (the task's workspace path, where the preview starts).
Tests pin the exact list.

## Stop-first item: loopback fetch to the gateway

Decision from T0 (PAR-21268). Stop-first because it depends on how the worker is run, and the release is stop-first anyway (new plugin, new capabilities).

- The gateway `pib-live-gateway` has its admin API on `127.0.0.1:41901`.
- `ctx.http` blocks private and reserved IPs (`server/src/services/plugin-host-services.ts`), so it cannot reach it.
- Plugin workers are plain Node children with no `--permission` flags and an empty `NODE_OPTIONS`, in `paperclip.service`, which sets no `IPAddressDeny`. So the worker uses plain Node `fetch` to `http://127.0.0.1:41901`. T0 proved this with an equivalent process (same node, uid and cgroup), not inside a deployed worker.
- Boundary, stated plainly: every agent and plugin runs as uid `paperclip`, so same-uid is the boundary. The admin API has no bearer.
- `gatewayFetch` takes a path only, refuses any URL that leaves that origin, refuses redirects and times out after 5 s.
- First deploy (T9a/T9b) must run one `fetch('http://127.0.0.1:41901/health')` from the real worker and record the result.
- This breaks if `paperclip.service` later gets `IPAddressDeny`, or workers get `--permission`. Then the plugin needs a different route to the gateway (a new decision).

## Release

Stop-first (new plugin, new capabilities). Nothing deploys from this ticket; Stage B (T9b) deploys it. Not enabled for any company until then.

**Order matters at release:** `partnersinbiz.live` is in the kit's `GUARDED_PLUGINS`, so Setup refuses the `enforce` access switch for a company until live has confirmed that company's access revision. Live must be deployed and enabled (T9b) before anyone flips a company to `enforce`, or the flip is refused. Merging to `development` is safe; only the release order matters.

## Checks

`pnpm --filter @partnersinbiz/plugin-live typecheck | test | build`
