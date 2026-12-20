# Live Build View (plugin `live`)

Watch an agent's build as a live preview on the task, pin what you want changed, and the agent picks it up.
Plan: PAR-21208 `plan` document, revision 5. This package is T6a, the scaffold. The worker handlers come in T6b and the UI in T7.
Wave 1 pilot is the Paperclip UI Storybook; no Honk contact.

## What is here (T6a)

- Manifest `partnersinbiz.live`, slots `taskDetailView` (task card) and `page` (Stage), both behind the access gate.
- Three agent tools declared and guarded: `live_note`, `live_pending_pins`, `live_ack_pin`. Handlers answer "not available yet".
- One action, `live.token`, guarded, answers "not available yet". T6b builds it (user actor only, issue readable).
- Access table (`src/access-table.ts`) and guard registration (`src/worker.ts`), per skill `pib-plugin-access-guard`.
- `src/loopback.ts`: the only way the worker will reach the gateway (see below).

## Capabilities

Planned set: `events.subscribe`, `issue.comments.create`, `issue.attachments.write`, `issues.read`, `secrets.read-ref`, `agent.tools.register` (tools), `ui.detailTab.register` (the `taskDetailView` slot), `ui.page.register` (the `page` slot).
Streams and actions need no capability of their own: `server/src/services/plugin-capability-validator.ts` has no capability entry for `ctx.streams` or `ctx.actions` (checked 20 Dec 2026).
Added for the access guard, not part of the plan list: `access.members.read`, `plugin.state.read`, `plugin.state.write`, `events.emit` (the guard keeps grants in plugin state and confirms Setup's grant events).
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
