# Member access

How a company limits a member to his own client work, and what an agent run
may do on his behalf. Spec: PAR-15256 (plan rev 2); proof on PiB Demo:
PAR-15270.

## Two layers

| Layer | Where | What it limits |
|---|---|---|
| Core restriction | Paperclip host (`server/src/services/member-restriction/`) | Which host routes, plugins and agents a member reaches. |
| Plugin access grant | Setup plugin, enforced by the kit guard in every guarded plugin (`packages/plugins/pib-plugin-kit/src/access/guard.ts`) | What he may do inside a plugin, and on which CRM companies. |

A member is **restricted** when the core flag is set on his membership
(`PUT /api/companies/:companyId/members/:memberId/restriction`, owner or admin
only). The host refuses a flag on an owner or admin (422). Nobody can change
his own restriction.

## Two lists (core)

Both lists are on the restricted membership:

- **Plugin list** (`pluginKeys`): the plugins he may open. Any other plugin's
  pages, data, actions and tools answer 403 `MEMBER_RESTRICTED`.
- **Agent list** (`agentIds`): the agents he may chat with, assign or wake.
  For a run that works for him, an agent off his list does not exist: a
  sub-task assigned to it answers "Agent not found". A queued run whose person
  is re-derived to him and whose agent is not on his list is cancelled before
  the adapter starts (`member_restricted_agent_not_listed`).

**Connectors.** Under core `enforce`, a run that works for him gets no company
connector (Gmail, Drive and the rest are not listed in the tool gateway).
With `allowPersonalConnectors` (default false) it gets only the connectors he
signed in himself (`server/src/services/connection-intents.ts`).

## Two switches

| Switch | Values | Set by |
|---|---|---|
| Core mode | `off`, `report`, `enforce` | Owner session: `PUT /api/companies/:companyId/member-restriction-mode`. An agent key cannot read or change it. |
| Setup access switch | `off`, `report`, `enforce` | Owner or admin on Setup, People tab (`setup.access.set-mode`). |

- `report` records what would be refused (activity `member_restriction.denied`,
  one entry per person, rule and UTC day) and refuses nothing.
- `enforce` refuses.
- **Kill switch:** server env `PAPERCLIP_MEMBER_RESTRICTION=off` (exact value,
  restart needed) turns core restriction off for every company. Any other value
  is ignored and logged.
- Setup refuses `enforce` until every guarded plugin has confirmed the current
  access `rev`. It also asks the owner to confirm the people who would be left
  with no access.

**Core `enforce` wins over Setup.** Under core `enforce`, a restricted member is
scoped by his grant whatever Setup's switch is (`onBehalfOfRestricted`,
`plugin-acting-person.ts`). Under core `off`/`report` or the kill switch, the
grant applies only as Setup's switch says.

| Caller | Setup `off` | Setup `report` | Setup `enforce` |
|---|---|---|---|
| Owner, admin, local board | open | open | open |
| Unrestricted member, or restricted under core `off`/`report`/kill switch | as Setup says | as Setup says | as Setup says |
| Restricted, core `enforce`, no grant | refused | refused | refused |
| Restricted, core `enforce`, grant scope `linked` | his companies | his companies | his companies |
| Restricted, core `enforce`, `linked`, company-wide item | refused | refused | refused |
| Agent key, no person | as Setup says | as Setup says | as Setup says |

## Presets

A grant is a preset plus `allow`/`deny` keys (`packages/plugins/pib-plugin-kit/src/permissions.ts`).

| Preset | Scope | Use |
|---|---|---|
| `salesperson` | all | Sales work on every record. |
| `accountant` | all | Billing and accounting. |
| `viewer` | all | Read only. |
| `manager` | all | Manager resources. |
| `fullAccess` | all | Every key. |
| `client` | linked | A client person, limited to linked companies. |
| `clientManager` | linked | **Own companies only.** All client work on his companies; no settings, reports, Accounting, Payroll, Setup, Mailbox, Cockpit or Voice. |

Under `linked`, a company-wide item (mailbox, accounting, payroll, reports,
settings) is refused with "This item is company-wide and is not open under own
companies". Setup refuses to save such a linked grant (422).

## His companies

His companies are the CRM companies where he is `owner_user_id` or in
`manager_user_ids` (`packages/plugins/plugin-crm/src/managers.ts`, `managedAccountIds`). The
other plugins read the same list from their CRM copy. A read that fails
refuses the call.

Under a `linked` grant he may:

- create a CRM company (he becomes its owner);
- create contacts and deals on his companies only (a contact must name at
  least one company, and every company named must be his); import contacts
  (one bad row refuses the whole import);
- create a core project (he becomes its privacy owner) and link it to his
  company (`link-client-project`). Both the company and the project must be his.

Another person's company, contact, deal or project gets the same answer as a
guessed id ("Company was not found", `found:false`, 404), so its existence is
not revealed. Owners see everything. Other restricted members do not see his
records.

## Who a run works for

Every run has one person (`responsibleUserId`). Plugins and the guard use that
person's access.

Under core `enforce`, for a run on task T, the host walks T and its ancestors
(same company, at most 12 levels, cycle-safe). If a node's responsible person
or creator is restricted in that company, the run works for him. The nearest
node wins; on one node, the responsible person comes before the creator. This
holds whoever caused the wake: an owner's comment, an assignment, a blocker
resolving, a child completing, a timer or a recovery.

- A chat run works for the conversation's person.
- The comment and assign answers carry `runWorksFor` when the run works for
  someone other than the caller, and `wakeSkipped: "agent_not_listed"` when no
  run starts.
- When the person changes between runs in one agent session, the next run
  starts a fresh session.
- Under core `off`/`report` or the kill switch, nothing changes.
- If the resolver fails: 503 `MEMBER_RESTRICTION_UNAVAILABLE`; no run starts
  (`server/src/services/heartbeat/task-person.ts`).

## Hard stops and cards

Hard stops stay with the owner (`packages/plugins/plugin-cockpit/src/decision-rights-model.ts`:
client production, money, logins, legal or client commitment, store release,
data delete; CRM `HARD_STOP_APPROVAL_KINDS`).

- A run that works for a restricted member creates `request_confirmation`,
  `request_checkbox_confirmation`, `request_item_verdicts` and `suggest_tasks`
  cards addressed to the **company owner** (`default_responsible_user_id` if
  that user is an active owner, else the earliest active owner; no owner: 422).
  `ask_user_questions` keeps its default (in chat: him).
- An explicit addressee from such a run may only be him or an owner (else 422).
- He sees owner-addressed cards on his task but cannot respond, accept,
  reject, give verdicts, resolve from a comment, withdraw, dismiss, skip or
  cancel them (403 `interaction_addressee_mismatch`).
- `/decisions` and core approvals are closed to him under `enforce`.
- Plugin approvals about one of his companies go to him for `his` kinds and to
  the owner for `owner` kinds or unlisted kinds (kit `approvals.ts`; table in
  the PAR-15256 plan, 3.5). Every Ads proposal and every Billing money send
  goes to the owner.

## Server secrets

Agent child processes get an environment built from an allowlist
(`buildAgentChildEnv`, PAR-15260). Server secrets, for example
(`PAPERCLIP_AGENT_JWT_SECRET`, `PAPERCLIP_TOOL_ACTION_SIGNING_SECRET`,
`PAPERCLIP_SECRETS_*`, `PAPERCLIP_CONFIG`, `PAPERCLIP_QA_USER*`,
`DATABASE_URL`, `BETTER_AUTH_SECRET`; full list: `SERVER_SECRET_ENV_KEYS` in
`packages/adapter-utils/src/agent-child-env.ts`) never reach a run, and an agent config
that sets one is refused (422). Rollback: `PAPERCLIP_AGENT_ENV_ALLOWLIST=off`
(only an operator with the owner told turns it off; it reopens the gap).

## Limits that are still open

- **Shell (G2).** A run's process runs on the host as the server's OS user.
  The checks above are at Paperclip's API, plugin and tool-gateway doors. A
  shell command that reads host files, or a tool the adapter itself loads,
  does not pass through them. Example: a `claude_local` run can see the claude.ai
  account connectors of the host's Claude login (found on PiB Demo, PAR-15270).
  The sandbox for runs that work for a restricted member is Tier 3 work
  (Noor).
- **Automation tasks (G4).** A task an automation creates about his company,
  with no person behind it, does not yet work for him. This waits on PiB's
  answer to Q6 (PAR-15255).
- **Setup `enforce` with a missing plugin.** Setup counts every guarded plugin
  in the kit list, installed or not. On an instance without one of them,
  Setup cannot reach `enforce` (PAR-15270 finding). Core `enforce` still
  scopes restricted members (see above).
- Personal mailboxes (stage D) and Cockpit/Paper (stage E) are separate stages.

## Checking a company

- Core mode: `GET /api/companies/:companyId/member-restriction-mode` (owner
  session).
- A member's view: as him, `GET /api/cli-auth/me` gives `memberships[]` with
  `restricted` and `restrictionMode` per company; `GET /api/auth/get-session`
  gives `memberRestrictions[]` with `companyId`, `restricted` and `mode`.
- Refusals: `GET /api/companies/:companyId/activity?entityType=company&entityId=<companyId>`,
  filtered on `member_restriction.denied`.
- A run's person: `responsibleUserId` on `GET /api/issues/:id/runs`. Runs on
  a chat or task you cannot read are blanked in the company run list.
