# Preview profiles (templates)

Templates only. The gateway never reads this folder: a profile reaches it through
`POST /previews/:id/start`, read by the plugin from the owner-set company config. Copy a
template, set `cwd` to the real absolute path, and store it in that config.

- `static-fixture.json`: the tiny Stage A site in `fixtures/static-site/`. `cwd` is this package.
- `storybook.json`: Paperclip UI Storybook (wave 1 pilot). `cwd` is the task worktree's `ui/`.
  `pnpm storybook` hard-codes `-p 6006`, so the profile runs `storybook dev` directly. The
  `PIB_LIVE_HMR_CLIENT_PORT=443` env makes `ui/storybook/.storybook/main.ts` set
  `server.hmr.clientPort`, so the HMR socket goes through the gateway, not the child port.

No profile may declare `egress`: the unit denies outbound traffic, and the loader refuses any
profile that names it (`egress_not_supported`).

## Tests

`test/profiles.test.mjs` runs by default (fixture through the gateway, egress refusal). The live
check that a child's outbound call is denied needs the unit's BPF deny, so it is measured on the host in
T9a/T10; `fixtures/static-site` serves `/egress-probe` for that.

`test/storybook-live.test.mjs` is opt-in (real Storybook + Chromium):
`LIVE_TEST_STORYBOOK=<abs ui/> LIVE_TEST_CHROMIUM=<abs chromium> PATH=<ui/node_modules/.bin>:$PATH npm test`.
