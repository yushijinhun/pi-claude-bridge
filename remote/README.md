# pi-claude-bridge-remote

Run Claude Code for [pi-claude-bridge](https://github.com/yushijinhun/pi-claude-bridge/tree/customized) on another machine. pi, its tools, files and session history stay on your machine (A); the machine with the Claude login (B) runs `claude` through this package's daemon. The model reads pi's system prompt, pi's tools and pi's messages. The daemon keeps out what Claude Code adds on its own: its system prompt and its notes about the machine, the date, the login and the model.

Experimental. The design, what crosses the connection and the test results are in [REPORT.md](REPORT.md).

## On B

The daemon runs from a checkout of this repository. Log in with `claude auth login`, then:

```sh
git clone -b customized https://github.com/yushijinhun/pi-claude-bridge && cd pi-claude-bridge
npm install --omit=dev --workspace remote    # the daemon's one dependency, ws
umask 077; head -c 32 /dev/urandom | base64 > ~/.config/claude-remote-token
./remote/daemon.mjs --token-file ~/.config/claude-remote-token --claude "$(command -v claude)"
```

**Upgrade B first.** After a `git pull`, run the `npm install` line again if `remote/package.json` changed, then restart the daemon. A daemon serves older bridges too. A bridge newer than its daemon can send a request the daemon refuses.

The daemon speaks plain `ws://` on the address `--listen` gives (default `127.0.0.1:7878`) or on a Unix socket. Reach it in one of these ways:

- **ssh tunnel between Unix sockets**, when other users share A or B. Any user can listen on a loopback port that nothing holds, such as the daemon's while it is down or the tunnel's end while ssh is down, and gets the token of whoever connects there; a socket in a directory only you can change cannot be taken that way. Start the daemon with `--listen unix:$HOME/.claude-remote/daemon.sock`, and on A run `mkdir -m 700 -p ~/.claude-remote` and `ssh -N -o StreamLocalBindUnlink=yes -L ~/.claude-remote/b.sock:/home/you/.claude-remote/daemon.sock B` (B's path, written out). Use `ws+unix:///home/you/.claude-remote/b.sock` (A's path). The sockets protect only in directories no other user can write to.
- **ssh tunnel between loopback ports**, when nobody else uses A or B: `ssh -N -L 7878:127.0.0.1:7878 B`, and use `ws://127.0.0.1:7878`.
- **Directly**: `--listen 0.0.0.0:7878` (or one of B's addresses), and use `ws://B:7878`. The token and everything else cross unencrypted, and anyone who can reach the port can keep pi out: connections that have not shown the token count toward the daemon's connection limit (`--max-runs` plus 32) for up to 10 seconds each, and the daemon logs every one it refuses. Use it on a network you trust.
- **TLS reverse proxy on B** (nginx, Caddy, ...) in front of the daemon. Pass the `Upgrade`, `Connection` and `Authorization` headers and keep idle connections open for longer than 20 seconds. Use `wss://your-host/`. A checks the proxy's certificate as any Node TLS client does; for a certificate from a private CA, start pi with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`.

Options take `--name value` or `--name=value`, and an unknown option stops the daemon. `--listen` takes `host:port` (default `127.0.0.1:7878`; an IPv6 host in brackets, `[::1]:7878`), or `unix:` and a socket's absolute path (its directory is created if missing). Other options: `--max-runs` (concurrent runs, default 8), `--keepalive-seconds` (default 20, at most 30), `--path` (default `/`), `--keep-days` (how long B keeps a session file, default 30), `--spawn-cwd` and `--tmp-dir` (defaults under `/tmp/claude-remote-<uid>/`; created again before each run, and refused if another user could change them; one daemon at a time per spawn directory), `--agent-sdk-version` (the Agent SDK the bridge pins). The token can also come from `CLAUDE_REMOTE_TOKEN`.

B's own Claude Code settings (`settings.json`, hooks, `CLAUDE.md`, rules, skills) are not loaded. Put anything Claude Code needs besides the login, such as a proxy or Bedrock variables, in the daemon's environment.

### What the model reads

pi's system prompt is the whole system prompt, and the tools are pi's. Claude Code's own system prompt is never sent: an older bridge sends pi's prompt as an addition to Claude Code's, and the daemon makes that addition the whole prompt. A summary uses the prompt pi gives it.

The daemon loads [the bundled mod](context-mod/hooks/register.js) into every Claude Code it starts, summaries included. The mod removes what Claude Code adds to a conversation on its own:

| What Claude Code adds | In the model's input |
| --- | --- |
| Blocks in front of the first message: instruction files, the login's email, the date | Removed. |
| Reminders: B's working directory, platform and shell, the date and a notice when it changes, the login's organization and email, the model's name and knowledge cutoff, and any kind a later version adds | Removed, including the ones a session file already holds. |
| A note around a message you send while the model is working | The line in front stays: `The user sent a new message while you were working:`, then your message. The paragraph after it, which names Claude Code, is removed. |
| An identity line in front of the system prompt: `You are a Claude agent, built on Anthropic's Claude Agent SDK.` | Removed, with Claude Code 2.1.346. |
| A text of its own when it resumes a turn that stopped part-way, as after an [account switch](#multiple-subscriptions): `Continue from where you left off.` | The daemon sets it to `[pi-claude-bridge] Continue the interrupted turn.` and the mod takes that out of every request, with Claude Code 2.1.346. The request that resumes the turn is then the interrupted request again. |
| A `DeferredToolPlaceholder` tool, for tool search | Not sent: the daemon turns tool search off (`ENABLE_TOOL_SEARCH=false`). |

Besides pi's own text, three things remain:

- Claude Code's billing header, the first block of the system prompt (`x-anthropic-billing-header: …`).
- The bridge's note in a tool result it cut at 50,000 characters, which names the file on A that holds the full text.
- What the API itself tells the model, such as the format of tool calls. No request holds that text.

Claude Code no longer tells the model the date, or the model's name and knowledge cutoff. pi's prompt names the model; a conversation that depends on the date has to state it.

The identity line and the resume text are in Claude Code's own requests to the API, which the mod edits on their way out. Claude Code 2.1.346 sends the edited request. Claude Code 2.1.321 refuses to send one, so the mod lets the request go as Claude Code wrote it: with 2.1.321 the identity line stays in every request, and `[pi-claude-bridge] Continue the interrupted turn.` stays in the requests of a resumed turn. The daemon's log says so (`left a model request as it was: …`).

The daemon's log names each thing the mod removed, once per daemon start (`Claude Code plugin pi-remote-context: removed attachment environment`). A reminder kind that a new Claude Code version adds shows up there.

The daemon passes `--system-prompt-snapshot off` on provider turns. A session recorded with another system prompt, such as Claude Code's own in front of pi's, gets the current prompt on its next turn; that turn misses the prompt cache. A session recorded by a local Claude Code can also hold files it read for `@path` mentions in a prompt. Those are reminders, so the model no longer gets them once the session runs through the daemon. The path stays in the prompt, and the model can read the file with pi's tools.

This requires Claude Code with [mods](https://code.claude.com/docs/en/plugins/mods/overview) enabled (tested on 2.1.321 and 2.1.346). Safe mode and [managed policy](https://code.claude.com/docs/en/plugins/mods/admin) can block the hooks; for a Team or Enterprise login see below. The mod signals when its hooks run. A worker that answers `initialize` without that signal reads no prompt: the daemon stops it, and the run fails with `Claude Code did not start the remote context mod` (an [account pool](#multiple-subscriptions) goes on with another account). The worker stays for two seconds before it is stopped, so that Claude Code can fetch its organization's settings: with settings cached before the organization allowed the mod, every start would fail the same way.

### What A gets back

B keeps its own session file. A gets a copy with A's working directory and without the host's environment, Git branch, account records or API request logs. A file on A that holds such records, such as a session a local Claude Code recorded, is replaced whole on its next turn through the daemon. The daemon also clears account and path details from SDK startup messages. A failure reaches A in Claude Code's own words, such as `API Error: 529 Overloaded.`; the login's address, its account and organization ids and B's directories become `[redacted]` wherever that text or a startup message holds them. Worker stderr stays in B's log. These filters preserve text in prompts, replies and tool results.

### Team and Enterprise logins

For a Team or Enterprise login, and on a machine with managed settings, Claude Code loads a [built-in guard](https://code.claude.com/docs/en/plugins/mods/admin#know-what-happens-by-default) that skips the hooks of a mod loaded the way the daemon loads its own. An Owner of the organization can allow it in claude.ai under Organization settings → Claude Code → Managed settings:

```json
{
  "prependPlugins": [],
  "forceRemoteSettingsRefresh": true
}
```

- `"prependPlugins": []` leaves the guard out for every member, so any mod a member loads gets every hook. The guard has no narrower option, and settings for a group of members need an Enterprise plan. To keep the guard, Claude Code's docs describe how to [register a mod as the organization's own](https://code.claude.com/docs/en/plugins/mods/admin#install-your-organizations-mods).
- `"forceRemoteSettingsRefresh": true` makes Claude Code fetch these settings before it decides about the guard. Without it Claude Code starts from the settings it cached, in which a list cannot remove the guard, and the mod's signal comes too late.

Claude Code ranks an organization's server-managed settings above a `managed-settings.json` on B, so once the organization delivers any setting, a file on B cannot do this. For an organization that delivers none, `/etc/claude-code/managed-settings.json` on B with `"prependPlugins": []` is enough. Tested on 2.1.346 with a Team login whose organization delivers settings; the file on B with a made-up Team login only.

## Multiple subscriptions

Account selection and quota recovery run entirely in the daemon. Use the same setup for a daemon on your own machine or on another machine; local pi instances connect over a Unix socket or loopback URL using `provider.remote`. Clients keep one provider, one connection per query, and their existing session IDs. `pi-limits-wait` needs no changes.

Log in separately for each subscription:

```sh
mkdir -m 700 -p ~/.claude-accounts/personal ~/.claude-accounts/work
CLAUDE_CONFIG_DIR="$HOME/.claude-accounts/personal" claude auth login
CLAUDE_CONFIG_DIR="$HOME/.claude-accounts/work" claude auth login
```

Create `~/.config/claude-accounts.json`:

```json
{
  "accounts": [
    { "id": "personal", "configDir": "~/.claude-accounts/personal", "priority": 100 },
    { "id": "work", "configDir": "~/.claude-accounts/work", "priority": 50 }
  ],
  "scheduling": "priority",
  "exhausted": "error",
  "fallbackCooldownSeconds": 60
}
```

All supported top-level options:

| Option | Default | Meaning |
| --- | --- | --- |
| `accounts` | Required | Nonempty array of account definitions. |
| `scheduling` | `"priority"` | `"priority"` selects the highest-priority available account; `"sticky"` keeps the session's previous account while it remains eligible and available. |
| `exhausted` | `"error"` | `"error"` returns a rate limit when all eligible accounts are cooling down; `"wait"` keeps the query open until an account becomes available. |
| `fallbackCooldownSeconds` | `60` | Seconds to block an account after a quota failure without a usable future reset time. Must be at least `1`; fractions are allowed. A reported future reset takes precedence, plus one second. |

All supported account fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `id` | Required | Unique, nonempty string used in daemon logs. No character or format restrictions. |
| `configDir` | Required | Directory holding the Claude Code login. Supports absolute paths, `~/` on the daemon machine, and paths relative to the accounts file. Accounts must resolve to distinct real directories owned by the daemon user and protected from other users' writes. |
| `priority` | `0` | Higher numbers win when choosing among accounts. Must be a safe integer; negative values are allowed. |
| `models` | All models assumed supported | Optional nonempty list of exact Claude Code model IDs. Bare IDs and `[1m]` variants are separate entries; aliases and wildcards are unsupported. This filters eligibility, without granting model access. |

Unknown keys are rejected. Both scheduling policies exclude accounts that are ineligible for the model or still cooling down.

Start the daemon with the account file:

```sh
./remote/daemon.mjs \
  --token-file ~/.config/claude-remote-token \
  --accounts-file ~/.config/claude-accounts.json \
  --listen "unix:$HOME/.claude-remote/daemon.sock" \
  --spawn-cwd "$HOME/.claude-remote/worker" \
  --tmp-dir "$HOME/.claude-remote/tmp"
```

Then use `ws+unix:///home/you/.claude-remote/daemon.sock` in pi's existing `provider.remote.url` setting. Remote clients can reach this daemon through the tunnels described above.

- With `scheduling: "priority"` (the default), higher `priority` wins among eligible accounts with quota available. With the example above, personal is used first, then work. After personal's quota resets, the next query prefers it again even if the session last used work. At equal priority, the daemon prefers the session's previous account, then fewer active workers, then configuration order.
- With `scheduling: "sticky"`, the session's previous account wins while it remains eligible and available, even if another account has a higher priority or has recovered quota. When that account cannot serve the request, or a session has no previous account, selection falls back to priority, then fewer active workers, then configuration order.
- When a request hits a quota limit, the daemon records the reset, stops that worker, and continues the unfinished turn with another eligible account. Completed tool calls and their results remain in the transcript. The new worker resumes the session once the client's tools are registered, and sends the interrupted request again: the text Claude Code adds to such a request is removed (see [What the model reads](#what-the-model-reads)). A prompt the bridge wrote into the session file, which it does after a tool result, is resumed the same way, and with `exhausted: "wait"` it waits for an account with quota as a prompt sent on stdin does. The replacement worker uses its own login, and the model is told about neither login.
- `exhausted: "error"` (the default) returns `Claude quota exceeded: rate limit (retry-after-ms=N)` when every eligible account is drained; the delay names the earliest reset. `pi-limits-wait` can handle this as an ordinary rate limit. Set `exhausted: "wait"` to keep the query open until a reset; cancellation and WebSocket keepalives still work.
- When the API refuses an account's login (Claude Code reports `authentication_failed`: a 401 it could not fix by renewing the token, or a login past its time limit), the daemon stops that worker and continues the turn with another eligible account, as it does for a quota limit. The account is then left out until its `.credentials.json` changes, which a new `claude auth login` does, so later requests start no Claude Code for it. The daemon's log names it (`account work: the API refused its login; not used until its credentials change`). To try an account again without a new login, delete `<configDir>/claude-remote/login-refused.json`. A login that keeps no `.credentials.json` in its directory is tried again after `fallbackCooldownSeconds`.
- When Claude Code on an account starts without the daemon's mod (see [Team and Enterprise logins](#team-and-enterprise-logins)), that worker reads no prompt. It stays for two seconds, so that Claude Code can fetch its organization's settings, and the account is tried once more. If the mod still does not run, the account is passed over and tried again every five minutes, and the turn continues on the next eligible account. The daemon's log names the account once (`account work: Claude Code does not run the remote context mod; …`). With no account left that runs the mod, the run fails with `Claude Code did not start the remote context mod; check the daemon's version and hook policy`. A worker that takes over a turn, or resumes a prompt from the session file, sends its request unasked. On an account whose Claude Code has not run the mod in the last ten minutes, or is about to renew its login, a worker that only initializes goes first (`check=true` in the log).
- When no eligible account has a usable login, the run fails at once under either `exhausted` setting with `Claude credentials expired (401); see the daemon's log`, and asking again starts no Claude Code. The client is not told which accounts are affected; the daemon's log lists them once (`no usable login for <model>: sign in again (claude auth login) for personal, work`). The daemon also marks the failure as one that sending the request again cannot fix, and the bridge passes that on as `x-should-retry: false`, so `pi-limits-wait` shows the error instead of retrying. While another account is only waiting for its quota, the request is treated as a quota limit.
- An account can restrict eligibility with `"models": ["claude-opus-5-5", "claude-sonnet-5-5[1m]"]`. These are exact Claude Code model IDs; extended context is a separate entry. Without `models`, the daemon assumes the account supports every requested model.
- Reset times apply to their reported window: five-hour and general weekly subscription limits block all models, while an Opus weekly limit does not block Sonnet. Missing or unknown window types and Extra Usage rejections block only the exact requested model (including its `[1m]` suffix); they do not establish that other models have exhausted their included quota. A failed 429 without a reset uses `fallbackCooldownSeconds`. Per-account usage percentages are not forwarded as pool usage. Claude Code's Extra Usage settings still control billing.
- Text and thinking stream immediately. Tool-call frames and completed assistant records wait until the model response completes, so tools from an abandoned response never run. Frames after a tool call wait too, preserving their order. If a stream is interrupted, its partial text may briefly appear before Claude Code's usual retry replaces it. Pending prompts and held messages are each limited to 32 MiB per query.

Several daemons can use the same account directories simultaneously. Give each daemon its own listener, `--spawn-cwd`, and `--tmp-dir`. They share cooldowns through files under each account's `claude-remote/limits/`, and a refused login through `claude-remote/login-refused.json`; use the same real config directory wherever you use the same login. Different directories logged into the same subscription are not automatically recognized as one account. On different machines, cooldowns are local to each machine.

The accounts file reloads automatically, including when an editor replaces it by rename. Each account selection also re-reads it. Account additions, removals, priorities, scheduling policy, model eligibility and exhaustion settings apply to new queries and failovers; waiting queries recheck within one second. A running worker keeps its account until it finishes or needs to switch, so edits do not interrupt tools. Invalid or temporarily missing files are logged and the last valid config stays active. Cooldowns survive reloads.

The daemon's session cache is kept in `<real-spawn-cwd>.sessions`, separate from account working copies. Account config paths can be absolute, start with `~/`, or be relative to the accounts file. Account settings and hooks are not loaded. Environment credentials such as `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` are removed from pooled workers so they use the selected directory's login.

Verified with Claude Code 2.1.321 and 2.1.346 and Agent SDK 0.3.321 against a local mock API, including immediate text/thinking delivery, quota failures after tool results, the client's tools after a switch, what the model reads after a switch, account and host metadata filtering, accounts that start without the mod, sessions recorded without the mod, preserved thinking signatures, refused logins, interrupted streams, non-streaming fallback, queued prompts, summaries, forks, cancellation, priority and sticky scheduling, hot reload, and simultaneous daemons. Run `npm run test:remote-pool` from the checkout; it uses isolated dummy logins and makes no subscription requests.

## On A

pi needs the bridge from this repository; the `pi-claude-bridge` release on npm has no remote mode. Run `npm install` in a checkout and `pi install /path/to/checkout`, or `pi install git:github.com/yushijinhun/pi-claude-bridge@customized`, which makes pi clone that branch and run `npm install` there. That install links this package into the bridge.

Put the token in `~/.config/claude-remote-token` and add to `~/.pi/agent/claude-bridge.json`:

```json
{ "provider": { "remote": { "url": "ws://127.0.0.1:7878", "tokenFile": "~/.config/claude-remote-token" } } }
```

Behind a reverse proxy, use its `wss://` URL instead. A `ws+unix://` URL gives a socket's absolute path. `CLAUDE_BRIDGE_REMOTE` and `CLAUDE_BRIDGE_REMOTE_TOKEN` set the same from the environment.

In this mode the bridge ignores `autoMemoryEnabled: true`, `strictMcpConfig: false` and `pathToClaudeCodeExecutable`, and pi shows a warning when they are set: auto memory would be kept on B for every project at once, MCP servers from Claude Code's config would run on B, and the daemon picks the binary. A provider `env` (in `auth.json` or per request) does not reach Claude Code either. `userSettings` and `disableAllHooks` have no effect and give no warning: B loads no settings file either way, and the daemon's mod runs as hooks.
