# PiB Platform: agent guide

This fork of Paperclip carries the Partners in Biz plugins: CRM, Social, Billing, Mailbox, SEO, Partners, Campaigns, Accounting, Payroll, Cockpit, Setup and Ads (not installed yet), the shared `pib-plugin-kit` and `pib-plugin-ui`, and the WordPress connector. They run inside our own Paperclip (one company; clients are CRM companies). Plugin install is instance-wide, plugin settings are per company.

Every rule below was checked on 2026-10-06. If the code disagrees, trust the code and fix this file in your PR. The root `AGENTS.md` is Paperclip's own contributor guide for the whole product. Where it conflicts with this file, this file wins for work in this project.

## What you may change

- Only `packages/plugins/`. The one other file we own is `.github/workflows/pib-plugins-ci.yml`, plus the root `CLAUDE.md` that points at this guide.
- Never edit `server/`, `ui/`, `cli/`, `packages/db`, `packages/shared`, `packages/adapters` or the upstream plugin packages (`sdk`, `examples`, `sandbox-providers`, `plugin-llm-wiki` and the like). The fork merges upstream, so edits there conflict and are lost. Read them to match the host.
- If the bug is in the host, do not patch it. Write the finding on the issue (file, line, how to reproduce, what you expected) and mark it for Peet. Host patches and upstream reports are his call.

## Branches and workspace

- `development` is the working branch. `master` only moves with the upstream merge: never push to it and never merge upstream yourself.
- Work on a branch cut from `origin/development` (`fix/par-123-short-name`, `feat/...`) and open a PR into `development`. Never force-push `development`.
- The project uses one shared checkout and runs one task at a time. First step of every task: `git fetch origin && git switch development && git pull --ff-only`, then cut your branch. Last step: push, `git switch development`, leave the tree clean. Never reset or discard another run's changes: stash them with a message.
- Merging to `development` does not put anything live. Only a deploy does (see below).

## Setup and checks

- First, once per fresh checkout and after a lockfile change: `bash packages/plugins/agent-setup.sh`. It puts Node 24 first (`/opt/node24/bin`; the default `node` is 20), installs with `--frozen-lockfile --ignore-scripts`, builds the plugin SDK and links the embedded Postgres libraries. Without that last step every `*.pg.spec.ts` test fails with "Postgres init script exited with code 127". That is the setup, not your change.
- No ad-hoc clones (the VPS disk hit 100% on 2026-10-22): never clone or copy this repo into `/tmp` or your agent workspace. Use the issue's managed worktree, or `git worktree add` under `.paperclip/worktrees` for a second look at a branch. For before/after or QA builds, reuse one worktree and switch commits. Install only with `corepack pnpm install --frozen-lockfile --prefer-offline`. Delete any scratch folder you made before the run ends and say so in the closing comment.
- Dependencies are shared: every checkout of this repo on the VPS (managed worktree, `pib-scratch/<PAR-n>`, hand-made `*-wt`) installs from one pnpm store, `~/.local/share/pnpm/store/v3`, by hard links. Measured 2026-10-21 with `df`: a fresh worktree with install plus SDK and CRM build costs about 310-330 MB, not the 2.3-2.6 GB `du` shows per folder. The rule: use `corepack pnpm` from inside the checkout (it pins pnpm 9.15.4, so it picks store v3; a bare `pnpm` of another major makes a second store and full copies), install with `--frozen-lockfile --prefer-offline`, never copy or move a `node_modules` folder, and keep the checkout on the same filesystem as the store. `agent-setup.sh` already does this. `node_modules` stays per tree and writable, so a build in one worktree cannot change another. Deleting one tree's `node_modules` frees only that ~300 MB, because the files stay in the store.
- pnpm comes through corepack (`corepack pnpm ...`, version pinned in the root `package.json`). Run it from inside the checkout.
- Before you call work done, in each package you changed: `cd packages/plugins/<pkg> && corepack pnpm typecheck && corepack pnpm test && corepack pnpm build`. A change to `pib-plugin-kit` or `pib-plugin-ui` needs the same in every plugin that uses it. The kit's `test` also runs the contract tests that check skill text against the registered tools of every plugin.
- CI (`PiB plugins CI`) runs the same three steps for every package on each PR. A red check blocks the merge.

### Whole-feature verification & unhobbling
- **Verify the finished feature as a whole** against clear completion criteria (end-to-end flow, UI render, RBAC/access guard, persistence, cross-plugin events, and canary cleanup) rather than running redundant per-step reviewers or micro-reviews on every subtask. Feed specific failures back with a bounded retry cap.
- **Keep hard safety boundaries, prune process micromanagement.** Skills and agent instructions should state the goal, why it matters, completion criteria, and real boundaries (live DB isolation, canary-only testing, RBAC, additive migrations) — avoid rigid step-by-step recipes, "double-check your work" rituals, or shouting boosters (`IMPORTANT`/`CRITICAL`).
- **Report harness friction.** In unattended runs, if a missing file, broken credential, silent tool failure, narrow tool, or contradictory skill blocks you, call `partnersinbiz.cockpit:report-harness-friction` so the Operator can fix the harness. Run `partnersinbiz.cockpit:harness-audit` to audit skills and friction trends.

### Local Paperclip servers never touch the live database (PAR-7750, 2026-11-04)
Agent runs export `PAPERCLIP_CONFIG` and `PAPERCLIP_INSTANCE_ID` pointing at the live instance, and those override a worktree's `.paperclip/.env`. A server started with them connects to live, and its startup rewrites skills, grants and plugin rows with your branch's code. Stopping it doesn't undo that. On 4 Nov it took 4 minutes to break three skill rows.
- **Start it with a clean environment:** `env -i PATH="$PATH" HOME="$HOME" PAPERCLIP_HOME=<worktree home> PAPERCLIP_INSTANCE_ID=<worktree instance> PAPERCLIP_CONFIG=<worktree config> <start command>`. Never start one with your run's environment, and never leave `DATABASE_URL` set.
- **Read the startup banner before doing anything else.** It must say embedded PostgreSQL on a port other than 5432. If it says otherwise, stop that server at once (your own PIDs only).
- **If it did reach live:** comment on your issue for Peet at once, and don't delete your worktree, its home folder or any scratch files until he says so. Rows may point at them.

### Test and acceptance runs clean up after themselves

Any run (unit/integration/acceptance/canary/manual QA) that creates data in a shared or real environment (canary clients, invoices, quotes, contacts, deals, issues, files) must delete it again before it ends, on pass and on fail. Acceptance journeys end with `cleanup-canary`, and Billing removes the canary client's invoices/quotes when the CRM emits `company.deleted`. Test data must never show up in Drafts to send, finance or client views. If you leave data behind (e.g. run aborted), delete it with the cleanup tools (`cleanup-canary`, `delete-draft-invoice`, `delete-draft-quote`) in the same run and say so in the ticket comment.
- Commit per plugin with `fix(<plugin>):`, `feat(<plugin>):`, `chore(<plugin>):` or `docs:` prefixes.

## What a release needs

- A dependency change commits `pnpm-lock.yaml` in the same PR, whatever `doc/DEVELOPING.md` says. Our CI and deploys install with `--frozen-lockfile`.
- Bump the plugin's version in its `package.json` and everywhere its manifest takes it from: a `version:` literal in `src/manifest.ts` or a `VERSION` constant it imports (it differs per plugin, so run `grep -rn "<old version>" packages/plugins/<pkg>/src`). The deploy refuses a build whose manifest version differs from `package.json`, or a version that is already live.
- Migrations are additive. Add the next numbered file in `<plugin>/migrations/`. Never edit or delete one that has been applied: a rolled-back deploy keeps its migrations, so the old code must run on the newer schema.
- A new migration file, or a changed `capabilities` or `coreReadTables` list, makes the release stop-first: it waits for a quiet moment, stops Paperclip and restarts it. Say so in the PR title or description. Anything else ships src-only with no restart.
- A plugin's skill text reaches every company's agents on the next deploy. Say in the PR when a change alters what agents do for clients.
- Renaming or removing the read-only tool that a plugin's smoke test calls fails the deploy's smoke test on purpose. The smoke table lives in the ops repo, which you cannot edit. Name it in the PR so it is changed with the release.
- If a plugin writes files into its own `dist/` while it runs (the CRM does under `dist/ui/s/`), the deploy script must exclude that folder. Tell the Delivery Lead before you add another.

## Deploying

- You do not deploy. After the merge, the Delivery Lead asks the deploy runner: `pib-deploy-request deploy <plugin> --issue PAR-n --sha <merge commit on development>`. A src-only release goes live within minutes. A stop-first release waits for the night window and for no agent run in flight, and never forces a restart. The result comes back as a comment on the issue.
- The runner can refuse (a hold on that plugin, the daily cap, a failed earlier deploy). Read the reason in `pib-deploy-request status <id>` and comment it on the issue. Do not try another route: no ssh, no root, no deploy scripts.
- Installing a plugin that is not on the server yet (`plugin-ads` is the first) is Peet's, not a normal release.

## Stop and ask Peet (put it on the issue, one batched question)

- Anything in `server/`, `ui/` or `cli/`, host patches, Paperclip upgrades, or the VPS as root.
- Opening, commenting on or filing anything upstream (`paperclipai/paperclip`).
- GitHub org, ruleset, branch protection, token or secret changes.
- Client repos and client sites. This project is the platform only. A client task goes in the client's own project.

## Secrets

- Never print, log, quote or commit token or environment values, in an issue, a comment or a PR. Name where a credential lives, never its value.
- Use the GitHub credential only for pushing and PRs on this repo.

## Access control (PAR-5715, added 2026-10-27)

Paperclip roles are company-wide, so the kit (`pib-plugin-kit/src/permissions.ts`, import `@partnersinbiz/pib-plugin-kit/permissions`) adds per-area, per-action permissions and record scoping.

- A permission is `<resource>:<action>`, e.g. `billing.invoices:view`. Actions: view, create, edit, delete, export, approve (each resource lists the ones it has). The catalog is `PERMISSION_CATALOG`; declare a new gate there and nowhere else. Sub-areas are separate resources (`billing.invoices` vs `billing.reports`, `crm.settings`).
- Effective permissions = preset + `allow` - `deny`. Default deny. Presets: salesperson, accountant, client, viewer, manager. Owners, admins and `local-board` bypass. Agents are not restricted by this layer.
- Record scoping: scopable resources (CRM contacts, companies, deals, projects, invoices, quotes, ...) are `all` or `linked`. `linked` limits rows to the CRM companies in the member's `linkedCompanyIds`; an empty list sees nothing. A grant with no preset and no override is `linked` (fail closed); set `all` explicitly. Overrides can be set per resource or per area. Non-scopable resources (`billing.reports`, `cockpit.dashboards`, `mailbox.mail`, settings) have no company to limit by, so under `linked` the guard refuses them (code `access_scope_not_scopable`) and `saveGrant` answers 422 listing the keys; give them scope `all` through an override or a preset whose scope is `all` (PAR-15255 3.4). A person core restricts (`onBehalfOfRestricted`: flagged, company on `enforce`) is decided by his grant whatever Setup's switch says.
- In code: `const access = await resolveAccess(ctx, companyId, actor)`, then `const d = assertCan(access, "billing.invoices", "view")`, then filter with `scopeRows(d, rows, r => r.crmCompanyId)` or `scopeCompanyIds(d)` in SQL. Do it in every action, API route and tool; check search, export and agent-tool paths too, not only the list view.
- Grants live in `ctx.state` (company scope, namespace `access`, key `u:<userId>`), one row per member. `saveGrant`/`clearGrant`/`listAccess` are owner/admin only and every change goes to the activity log with before and after; if the audit entry cannot be written the change is rolled back and refused.
- A plugin that uses this needs capabilities `plugin.state.read`, `plugin.state.write`, `access.members.read` and `activity.log.write`. Adding any of them makes that release stop-first.
- **Host limit (fixed by PAR-14297):** a `getData` handler (what plugin UIs use to read) now gets a frozen second argument `{ actor }`, the host's acting person: `actor.onBehalfOfUserId` (the signed-in user; null for the local board) and `actor.onBehalfOfRestricted` (true only for a restricted member in a company on `enforce`). Both data routes are board-only, so there is no agent or run on a read. Use `context.actor`, never a `userId` in `getData` params (those can be spoofed). A host older than this core sends no mark: `actor` is `{}`; treat that as unavailable and fall back to hide-only for client rows. Test with `harness.getData(key, params, { actor })`.

## Where the truth lives

- Plugin capabilities: `PLUGIN_CAPABILITIES` in `packages/shared/src/constants.ts` (read only). The manifest type is in `packages/shared/src/types/plugin.ts`, and the worker context in `packages/plugins/sdk/src/types.ts`.
- How to build a plugin: `doc/plugins/PLUGIN_AUTHORING_GUIDE.md`. Lifecycle and isolation rules: `doc/plugins/PLUGIN_SPEC.md` (its capability list is behind the constant).
- The short release runbook: `packages/plugins/DEPLOY.md`. It names the Mac deploy script; agents use the request tool above instead.
