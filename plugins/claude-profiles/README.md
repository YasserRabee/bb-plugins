# bb-plugin-claude-profiles

Use several Claude Code accounts in bb: a default account per project, and a
per-thread override. Each Claude Code command a thread runs gets its
account's `CLAUDE_CONFIG_DIR` (and, for accounts with a `claude setup-token`
token or a Console API key, a wrapper as `BB_CLAUDE_CODE_EXECUTABLE` that
exports `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`) through
`bb.providers.experimental_contributeEnv("claude-code", …)`.

## Live login check, plan and usage

`check` and the Settings rows ask Anthropic about each account on the
thread's machine, with the credential Claude Code would use there (the
account's token or API key, else the config dir's `.credentials.json`). They
use the calls Claude Code makes itself:

| Credential | Calls | Gives |
| --- | --- | --- |
| `/login` in a config dir | `GET /api/oauth/profile`, `GET /api/oauth/usage` | accepted or revoked, email, plan (Pro, Max 5x…), 5h and weekly usage |
| `claude setup-token` token | the same | accepted or revoked only: the profile call answers 403 (no `user:profile` scope) and usage answers 429 |
| Console API key | `GET /v1/models` | accepted or revoked; API keys have no 5h/weekly limits |

A 401 is reported as "revoked or expired", apart from a missing config dir or
login. An expired access token in a config dir is not called: Claude Code
refreshes it on its next run. On macOS the config dir's login is in the
Keychain and is not checked. The server keeps the last answer in memory for
3 minutes (longer if usage answered 429 with `retry-after`), and re-checks
only while a picker is open or the Settings section is on screen.

## Provider usage card

The plugin publishes every account to bb's Provider usage card (sidebar
footer, chart icon) through the `provider-usage.v1` contract. Pick
**Claude Profiles** in the card's menu: one entry per account, the machine
login first, named "<profile> · <email>", with its plan, 5-hour, weekly and
per-model weekly windows. API-key profiles have no limits and are not listed.
The card reads the same cached answer as the pickers. A stale answer is
re-checked in the background, and the card's reload re-checks an account at
most once a minute, never before a 429's `retry-after`. When a check is
throttled, the card keeps the last windows it saw.

## Formerly claude-accounts

This plugin was called `claude-accounts` up to 0.2.2. bb keeps a plugin's
saved data under its id, so accounts, defaults and thread picks don't carry
over. Re-add each account with `bb claude-profiles add` (or Settings → Claude
profiles) and set the defaults again. Threads pinned under the old plugin are
pinned again on their next run.

The old plugin also left files on each machine that ran its threads: the
token or API key file and wrapper for each token account, in
`~/.bb/plugins/claude-accounts/host-data/profiles/<id>/`. Uninstall
`claude-accounts`, then delete that folder if it is still there.

- `resolve.ts`: profile shapes, token and API key validation, the pinning
  order, and the wrapper script. Pure, shared by every entry.
- `server.ts`: profiles and defaults in kv, tokens in kv (server-only), the
  env resolver, thread pinning in thread plugin metadata, the RPC methods, and
  the `bb claude-profiles` CLI.
- `host.ts` and `contract.ts`: work on the thread's machine: home dir, the
  live login check, token wrapper, and copying a session transcript between
  config dirs.
- `usage.ts`: parsing Anthropic's profile and usage answers, and the
  "82% of 5h · resets 14:00" label. Pure, so the app imports it too.
- `usage-source.ts`: the `provider-usage.v1` source for bb's Provider usage
  card (a copy of bb's contract and the mapping from a login check).
- `app.tsx`: the Settings section, the thread menu's "Claude account" submenu
  with its consent dialog, the Thread Info row, and the new-thread composer
  picker.
- `skills/claude-profiles/SKILL.md`: commands and rules injected into threads.

```sh
npm install
npm test           # pinning order, consent, secrets never exposed, transcript copy, login check parsing
npm run typecheck
bb plugin build
bb plugin install .
```
