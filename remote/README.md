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
| A text of its own when it resumes a turn that stopped part-way: `Continue from where you left off.` | The daemon sets it to `[pi-claude-bridge] Continue the interrupted turn.` and the mod takes that out of every request, with Claude Code 2.1.346. The request that resumes the turn is then the interrupted request again. |
| A `DeferredToolPlaceholder` tool, for tool search | Not sent: the daemon turns tool search off (`ENABLE_TOOL_SEARCH=false`). |

Besides pi's own text, three things remain:

- Claude Code's billing header, the first block of the system prompt (`x-anthropic-billing-header: …`).
- The bridge's note in a tool result it cut at 50,000 characters, which names the file on A that holds the full text.
- What the API itself tells the model, such as the format of tool calls. No request holds that text.

Claude Code no longer tells the model the date, or the model's name and knowledge cutoff. pi's prompt names the model; a conversation that depends on the date has to state it.

The identity line and the resume text are in Claude Code's own requests to the API, which the mod edits on their way out. Claude Code 2.1.346 sends the edited request. Claude Code 2.1.321 refuses to send one, so the mod lets the request go as Claude Code wrote it: with 2.1.321 the identity line stays in every request, and `[pi-claude-bridge] Continue the interrupted turn.` stays in the requests of a resumed turn. The daemon's log says so (`left a model request as it was: …`).

The daemon's log names each thing the mod removed, once per daemon start (`Claude Code plugin pi-remote-context: removed attachment environment`). A reminder kind that a new Claude Code version adds shows up there.

The daemon passes `--system-prompt-snapshot off` on provider turns. A session recorded with another system prompt, such as Claude Code's own in front of pi's, gets the current prompt on its next turn; that turn misses the prompt cache. A session recorded by a local Claude Code can also hold files it read for `@path` mentions in a prompt. Those are reminders, so the model no longer gets them once the session runs through the daemon. The path stays in the prompt, and the model can read the file with pi's tools.

This requires Claude Code with [mods](https://code.claude.com/docs/en/plugins/mods/overview) enabled (tested on 2.1.321 and 2.1.346). Safe mode and [managed policy](https://code.claude.com/docs/en/plugins/mods/admin) can block the hooks; for a Team or Enterprise login see below. The mod signals when its hooks run. A worker that answers `initialize` without that signal reads no prompt: the daemon stops it, and the run fails with `Claude Code did not start the remote context mod`. The worker stays for two seconds before it is stopped, so that Claude Code can fetch its organization's settings: with settings cached before the organization allowed the mod, every start would fail the same way.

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

## On A

pi needs the bridge from this repository; the `pi-claude-bridge` release on npm has no remote mode. Run `npm install` in a checkout and `pi install /path/to/checkout`, or `pi install git:github.com/yushijinhun/pi-claude-bridge@customized`, which makes pi clone that branch and run `npm install` there. That install links this package into the bridge.

Put the token in `~/.config/claude-remote-token` and add to `~/.pi/agent/claude-bridge.json`:

```json
{ "provider": { "remote": { "url": "ws://127.0.0.1:7878", "tokenFile": "~/.config/claude-remote-token" } } }
```

Behind a reverse proxy, use its `wss://` URL instead. A `ws+unix://` URL gives a socket's absolute path. `CLAUDE_BRIDGE_REMOTE` and `CLAUDE_BRIDGE_REMOTE_TOKEN` set the same from the environment.

In this mode the bridge ignores `autoMemoryEnabled: true`, `strictMcpConfig: false` and `pathToClaudeCodeExecutable`, and pi shows a warning when they are set: auto memory would be kept on B for every project at once, MCP servers from Claude Code's config would run on B, and the daemon picks the binary. A provider `env` (in `auth.json` or per request) does not reach Claude Code either. `userSettings` and `disableAllHooks` have no effect and give no warning: B loads no settings file either way, and the daemon's mod runs as hooks.
