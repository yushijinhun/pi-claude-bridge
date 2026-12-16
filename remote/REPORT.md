# Running Claude Code on another machine

pi, its tools and the authoritative conversation history stay on machine A. Machine B holds the login and runs Claude Code. B needs no project checkout, mount or shadow directories. A forwards pi's prompt and tool definitions; B chooses the command line and process environment.

## Result

The bridge uses the `pi-claude-bridge-remote` package in `remote/`:

- **A (bridge):** the Agent SDK still runs here. Its documented `spawnClaudeCodeProcess` hook hands Claude Code's stdio to a WebSocket instead of a local child process.
- **B (daemon):** `claude-remote-daemon` starts `claude` in one fixed directory, validates stdin and filters the SDK stream before returning it.
- **Connection:** one WebSocket per run, authenticated with a bearer token on the upgrade request. The daemon speaks plain `ws://` on any address or a Unix socket; A reaches it directly, through an ssh tunnel (between Unix sockets when other users share A or B), or through a TLS reverse proxy on B with `wss://`.
- **Tool calls:** pi's tools reach Claude Code as an in-process MCP server over the SDK control channel, which already travels inside that stdio. Steering and interrupts take the same path, so none of them needed changes. The daemon passes only the stdin messages the bridge sends; anything else ends the run before Claude Code sees it.
- **History:** A's copy of each transcript is authoritative. B stores its own file and usually returns just the new lines of A's filtered copy (see "Stored sessions on B").
- **What the model reads:** pi's system prompt, pi's tools and pi's messages. A Claude Code mod that the daemon loads removes what Claude Code adds on its own: its notes about B, the date, the login and the model, its identity line, and the text it resumes a turn with (see "What the model reads").
- **Images:** the model gets every image. Claude Code's line naming the copy it saved, which would be a path on B, is suppressed (see "Images").
- **B's own configuration:** B's Claude Code settings, hooks and instructions are not loaded.

Validation with real Claude Code binaries and Agent SDK 0.3.321 against a local mock API:

| Check | Result |
|---|---|
| `remote/test/e2e-mock.mjs` | 87/87 on Claude Code 2.1.321 and on 2.1.346, with A's project hidden from B by bubblewrap |
| `remote/test/e2e-pool.mjs` | 38/38 on 2.1.321 and on 2.1.346, including sessions recorded without the mod, account recovery and workers that start without the mod |
| Remote unit tests and typecheck | 30/30; `tsc --noEmit` clean |
| Real requests, recorded with `diag/capture-proxy.mjs` between Claude Code 2.1.346 and the API (see "Real requests") | 20 requests from real pi turns on a Team login whose organization allows the mod, 19 on Mythos 5.2 and 1 on Opus 5.5. In the 17 that went through this daemon, the system prompt is the billing header and pi's prompt, the tools are pi's, and the messages hold nothing of Claude Code's but the line in front of a message sent mid-turn |

## Architecture

```
machine A (pi, files, tools)                          machine B (claude login)
┌───────────────────────────────────────┐            ┌──────────────────────────────────┐
│ pi ── bridge ── Agent SDK query()     │    one     │ claude-remote-daemon             │
│        │  spawnClaudeCodeProcess ─────┼─WebSocket──┼─▶ spawn claude                   │
│        │  (pi-claude-bridge-remote)   │  per run   │     cwd = fixed empty directory  │
│        │                              │            │     env = B's own + fixed values │
│        │◀── stream-json, SDK control ─┼────────────┼── filtered stdout                │
│        │    (MCP tool calls, steers,  │            │                                  │
│        │     interrupts, rate limits) │            │ transcript: B's stored copy when │
│ pi tools ◀── in-process MCP server    │            │ A's hash matches, else sent;     │
│ transcripts: $CLAUDE_CONFIG_DIR/      │◀── exit ───┼── filtered session update        │
│   projects/<A cwd>/<id>.jsonl         │            │                                  │
└───────────────────────────────────────┘            └──────────────────────────────────┘
```

The WebSocket uses the subprotocol `claude-remote.v1`, and its upgrade request carries `Authorization: Bearer <token>`. Control messages are JSON text; byte streams are binary messages whose first byte names the channel:

| Direction | Message |
|---|---|
| A → B | `spawn` (first message): query kind, model, thinking level, session ids, whether the session file ends with the turn's prompt, A's working directory, and the SHA-256 of A's copy of the session to resume; never environment variables or arguments |
| B → A | `need`: B has no matching copy of the session |
| A → B | channel 3: A's copy of the session, only after `need` |
| B → A | `spawned` with the process id |
| A → B | channel 0: stdin bytes, checked line by line on B; `stdin-end`; `kill` with `SIGTERM` or `SIGKILL`; all only after `spawned` (before it, A stops a run by dropping the connection) |
| B → A | channel 1: filtered stream-json; channel 2: daemon diagnostics for refused input. Worker stderr stays on B |
| B → A | channel 4: appended lines of the filtered transcript, or the full client copy for a new session or a changed prefix |
| B → A | `exit`: exit status, the session id, offset and length of that file part, and the reason when the daemon stopped the run; then B closes |

Session files, A's copy on channel 3 and the update to it on channel 4, go in 1 MiB fragments, so pings and pongs get through while they travel (see "Keepalive and slow links").

The process object on A emits `close` only after that transcript is stored, so the bridge's existing wait for child exit (`QueryProcess.exited`) still guards every read of the file.

## Blockers

These are the places where Claude Code reads its own machine, or where the bridge assumes that machine is its own.

| # | Blocker | Evidence | Resolution |
|---|---|---|---|
| 1 | The bridge starts Claude Code as a local child process | `QueryProcess.spawn` calls Node's `spawn`; the summary path uses the SDK's default spawn | Both use `spawnClaudeCodeProcess`, which the SDK documents for "VMs, containers, or remote environments" (`sdk.d.ts`) |
| 2 | Transcripts live on Claude Code's machine, and the bridge reads and writes them directly | `syncSharedSession` uses `createSession`, `importHistory`, `savePrefixSession`, `readTranscript`, `deleteSession` and `statSync`; Claude Code resumes from `~/.claude/projects/<cwd>/<id>.jsonl` | A keeps every transcript at its usual path. B keeps the files it ran and resumes its own copy when A's copy hashes the same; otherwise A sends its copy. A installs the filtered file or appends the new lines |
| 3 | The working directory must exist on B | Node `spawn` fails with ENOENT for a missing cwd. Claude Code's working directory is `process.cwd()` at start-up (`Xvn=yZo()`), with no flag or environment override | The daemon uses one fixed empty directory (default `/tmp/claude-remote-<uid>/cwd`). It creates it again before each run, since a /tmp cleaner removes it after days without runs, and refuses it, and Claude Code's temporary directory, if another user could change either (test T20) |
| 4 | Claude Code adds text of its own to the conversation | Apart from the system prompt it sends reminders with B's directory, platform and shell, the login's email and organization, and the model's name; an identity line leads the system prompt | The daemon's mod removes every reminder but the line in front of a message sent mid-turn, including the ones a session file holds, and the identity line (see "What the model reads") |
| 5 | The date is in B's time zone | The `date` reminder uses local time, and a turn on a later date adds "The date has changed" | The mod removes it with the other reminders, including that notice. pi's prompt has no date, so the model is told none |
| 6 | `@path` in a prompt reads B's files, and a slash command runs B's custom commands | Measured: relative and absolute `@path` put B's file contents into the request and into the transcript returned to A; `/name` ran B's `~/.claude/commands/name.md` | The daemon marks every prompt and steer it relays `client_composed`, which turns off `@path` expansion and slash commands whatever A sends. The bridge also sets `verbatimPrompts` |
| 7 | Tool results over 50,000 characters are replaced by a path on B | Measured: 50,000 characters inline; 50,001 became `<persisted-output>… saved to <B session dir>/tool-results/…`. pi's read tool on A cannot open that path | `src/remote-results.ts` cuts results to 49,700 characters from the middle (pi's own trailing truncation note survives) and saves the full text on A, in a new file only the user can read, as pi saves its own truncated output |
| 8 | pi's environment would be passed through whole | The SDK hands the spawn function `ccChildEnv(process.env)` plus its own variables: about 100 entries, including `PATH`, `HOME`, `PI_SESSION_FILE` and any exported keys | The spawner never sends it, and the daemon refuses a request that carries `env`. Claude Code runs with B's environment plus fixed values the daemon sets (see "Claude Code's environment on B"); test T4 reads `/proc/<pid>/environ` of the remote process |
| 9 | A's command line, including A's paths, would reach B | `--debug-file=<A path>` when `CLAUDE_BRIDGE_DEBUG` is set; every flag the SDK builds on A | A sends no arguments. B builds the command line from four request fields (see "Claude Code's command line on B") |
| 10 | Possession of the token would give a shell on B | Claude Code's own tools, stdio MCP servers, plugins and settings hooks all run where Claude Code runs | A cannot pass flags at all. The daemon accepts only the request fields, checks each value (model id pattern, thinking level, UUIDs, snapshot types), and refuses any other field (test T9) |
| 11 | Claude Code's stdin takes commands that act on B | Measured on 2.1.308 through the daemon: a `bash_command` message ran a shell command on B and returned its output; an `mcp_set_servers` control request started a stdio MCP server, which is any command; `read_file` read files under the spawn directory; Claude Code also handles `set_cwd`, `update_settings`, `set_model` and other control requests there | The daemon passes only what the bridge's SDK sends (below) and ends the run on anything else (test T11) |
| 12 | Claude Code tells the model where it saved each image, on B | Measured on 2.1.308: a prompt image is followed by `[Image: source: <temp dir>/<spawn directory>/<session>/images/1.png]`, an image in a tool result by `[Image: source: <B's config>/projects/<spawn directory>/<session>/tool-results/mcp-….png]`. The model's tools run on A, where neither file exists | The daemon puts a plain file where each folder goes, so the save fails and Claude Code sends the image alone (see "Images") |
| 13 | B's own Claude Code settings would reach remote runs | Measured with `--setting-sources=user`, as a local bridge child uses: hooks in B's `settings.json` ran on B for every prompt, and their output reached the model; B's `rules/` did too when B's config directory is not named `.claude` | Claude Code on B runs with `--setting-sources=` (test T15) |
| 14 | A resumed chain can start at a missing parent | Claude Code may generate fresh reminders for that chain | The mod is asked about new and saved reminders alike (test T14) |
| 15 | Claude Code's output, including the tool calls pi runs on A, comes from B over the network | Whoever can pose as B can have pi's tools run commands on A | With `wss://` through a TLS reverse proxy, A checks the proxy's certificate as Node does for any client; `ws://` and `ws+unix://` rely on the way to B, such as an ssh tunnel or a socket. A stores only the session file it asked for (see "The connection", tests T16–T19, T21 and T23) |

These already worked over stdio and needed no changes: MCP tool calls, parallel tool results, steering (stdin messages with `priority: "next"`), followUps, interrupts and aborts, rate-limit events, partial-message streaming, and forks (`--fork-session --resume-session-at`).

### What the daemon lets through on stdin

The list comes from what Claude Code received during the integration tests (a wrapper on B copied its stdin) and from the SDK's own writers in `sdk.mjs`. The SDK also sends `control_cancel_request` for an aborted request that carries a signal, and none of the bridge's requests do.

| Message | Allowed content | Sent by the bridge for |
|---|---|---|
| `user` | fields `type`, `message` (`role: "user"`; text blocks, and image blocks with inline base64 data), `parent_tool_use_id: null`, `uuid`, `session_id`, `priority`; the daemon sets `client_composed` | prompts and steers |
| `control_request` `initialize` | `sdkMcpServers`, `sdkMcpServerManifests` (each with only `initializeResult`, `toolsListResult`), `systemPrompt` (strings), `appendSystemPrompt` (a string, which the daemon moves to the end of `systemPrompt`), `skills` (empty) | provider queries (pi's tools and pi's system prompt), summary queries (own system prompt, no skills) |
| `control_request` `interrupt` | no other field | aborts |
| `control_response` | `success` whose response holds only `mcp_response`, or `error` with a string | answers to Claude Code's calls into pi's tools |

Everything else is refused: other message types (`bash_command`, `update_environment_variables`, `keep_alive`, ...), other control requests (`mcp_set_servers`, `read_file`, `set_cwd`, `update_settings`, `set_model`, ...), `initialize` fields such as `hooks`, `agents` and `plugins`, extra fields on a prompt (such as `origin`) or on its blocks, images given by URL or file id (the API would fetch them, a file id from B's account), and permission answers. The daemon logs `refused pid=…`, stops Claude Code and names the reason in the run's `exit` message, which pi shows (see "Failures" under "The connection").

## What the model reads

A request that Claude Code sends for a pi turn through the daemon holds:

| Part | Content |
|---|---|
| `system` | Claude Code's billing header (`x-anthropic-billing-header: …`) in a block of its own, then pi's system prompt |
| `tools` | pi's tools, as `mcp__custom-tools__<name>` |
| `messages` | pi's prompts, the model's replies, tool calls and tool results. With Mythos 5.2 and Opus 5.5 the second message is an empty `system` message that carries the effort setting |

Claude Code on its own adds more. Each addition has its own way in, and its own removal:

| Addition | Where it comes from | What keeps it out |
|---|---|---|
| Claude Code's system prompt | the Agent SDK's `claude_code` preset, or a run without a prompt | The bridge sends pi's prompt as the whole system prompt. An older bridge sends it as the preset's addition (`initialize.appendSystemPrompt`), and the daemon moves that text into `initialize.systemPrompt`. A run without a prompt gets an empty one (`stdinOnB` in `daemon.mjs`) |
| A saved system prompt | Claude Code stores the prompt a session started with and uses it again on resume | `--system-prompt-snapshot off` on every provider run |
| Blocks in front of the first message: `claudeMd`, `userEmail`, `currentDate` | the `prompt.context` event | The mod answers with no blocks |
| Reminders: `environment`, `session_context`, `date`, `model` and other kinds | the `prompt.attachment` event, which Claude Code also raises for the rows a session file holds | The mod answers `{ text: null }` for every kind but `queued_command` |
| The note around a message sent mid-turn (`queued_command`) | the same event | The mod cuts the text where Claude Code's paragraph about itself begins |
| The identity line, a `system` block after the billing header | Claude Code's request to the API | The mod's `http.fetch` hook removes the block |
| The text a resumed turn gets | Claude Code's request; `CLAUDE_CODE_RESUME_PROMPT` sets the text | The daemon sets a marker, and the `http.fetch` hook removes it from every request |
| A `DeferredToolPlaceholder` tool, and a reminder that names tools held back | tool search | `ENABLE_TOOL_SEARCH=false` |

**The mod** ([`context-mod/hooks/register.js`](context-mod/hooks/register.js)). The daemon passes `--plugin-dir` with its own fixed path to every Claude Code it starts. A cannot choose a plugin. The mod lets one kind of reminder through and removes the rest, so a kind that a later Claude Code adds is removed too; [Claude Code's docs](https://code.claude.com/docs/en/plugins/mods/events) say that builds add and retire kinds. The mod reports each removal with `$.ui.log`. That arrives on B as a `ui_log` message, which the daemon keeps from A and writes to its log, each line once per daemon start (`Claude Code plugin pi-remote-context: removed attachment environment`).

**A message sent mid-turn.** The bridge sends a steer as a user message with `priority: "next"`. Claude Code gives it to the model after the next tool result, as a `system` message:

```
The user sent a new message while you were working:
<the message>

This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.
```

The mod keeps the first two lines. Without the first, the model has no sign that the text is the user's. A text without the last paragraph, which another version might send, passes unchanged.

**The identity line.** Claude Code has three: `You are Claude Code, Anthropic's official CLI for Claude.`, the same with `, running within the Claude Agent SDK.` at the end, and `You are a Claude agent, built on Anthropic's Claude Agent SDK.` A run with its own system prompt gets the third, in a `system` block between the billing header and the prompt. No prompt option leaves it out, and `prompt.compose` does not fire for a replaced prompt. The mod's `http.fetch` hook is asked about Claude Code's own requests. It parses the body of a `/v1/messages` request and removes a block whose text is one of the three. Claude Code fills in the billing header's `cch` value after the hook.

**The resume text.** When Claude Code resumes a turn that stopped part-way, it adds a text block to the last user message: the value of `CLAUDE_CODE_RESUME_PROMPT`, or `Continue from where you left off.` It ends a text block in front of that one with a newline, and moves the request's cache breakpoint onto the new block. The daemon sets the variable to `[pi-claude-bridge] Continue the interrupted turn.` (`RESUME_MARKER` in `protocol.mjs`; with an empty value Claude Code uses its own text). The `http.fetch` hook removes the block, takes the newline back and returns the breakpoint to the block before it, which makes the request the interrupted one again. Claude Code also writes the marker into the session file, as a user record with `isMeta`, and sends it with every later request of that session, so the hook removes it from each one. The record stays in A's copy of the session.

**Claude Code 2.1.321 sends no edited request.** With nonessential traffic off, which the daemon needs (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, see "Claude Code's environment on B"), 2.1.321 gives a request that a mod changed no login: `http.fetch: the session's credential is withheld: nonessential network traffic is disabled for this session`. The mod then sends the request as Claude Code wrote it and reports `left a model request as it was: …`. With 2.1.321 the identity line therefore stays in every request, and the marker stays in a session's requests from a resumed turn on. 2.1.346 sends the edited request. Everything else in the table works on both.

**When a hook fails.** Claude Code skips a hook that throws, and what the hook would have removed then reaches the model. Each prompt hook has a `.catch` that answers with the removal. The `http.fetch` hook has no such answer: a request it cannot read or edit goes out as Claude Code wrote it, and the mod reports that. A request that fails on its way is Claude Code's to retry, and the retry passes the hook again. Measured on 2.1.346 against the mock API, the hook edited requests with a system prompt of 1, 5, 12 and 30 MiB; the last took about 630 ms from start to answer.

**What stays.** The billing header is Claude Code's and goes out unchanged. The bridge's own note stays in a tool result it cut (blocker 7). The model also reads text that no request holds, which the API adds: how to format tool calls, the tool list in the API's rendering, and a sentence about calling tools in parallel.

**Checking the mod.** A listed plugin can have disabled hooks. A `classic.SessionStart` hook emits `ready` through `$.ui.log`. The daemon consumes it and requires it before passing on the SDK's initialization reply or `system.init`. The [managed guard](https://code.claude.com/docs/en/plugins/mods/admin) can block every hook of the mod. With `--safe-mode` the daemon stopped the worker and the mock API received no request. The Agent SDK writes the prompt right behind `initialize`, so B keeps what A sends behind `initialize` until Claude Code has answered it with the signal: a worker without the mod has read no prompt when it is stopped. One that resumes a prompt from the session file is stopped at the same reply, some milliseconds before its request would leave.

**A worker without the mod.** For a Team or Enterprise login, or with managed settings on B, Claude Code's guard passes the hooks of a `--plugin-dir` mod over unless the organization's settings leave the guard out ("Team and Enterprise logins" in [README.md](README.md)). Claude Code decides that from the settings it cached and fetches the current ones meanwhile. Measured on 2.1.346 with a Team login: the guard was decided 53 ms after the start, `SessionStart` fired at 75 ms, the initialization reply came at 81 ms and the fetch returned at 222 ms. A worker stopped at the reply exits before the fetch ends, so with settings cached before the organization allowed the mod, three starts in a row failed the same way. With `forceRemoteSettingsRefresh` in the settings the fetch (140 ms) comes before the decision (157 ms). A worker without the mod has read no prompt, so B leaves it running until two seconds after its start (`SETTLE_MS` in `client-output.mjs`) and then stops it; an idle Claude Code updated its cache after 205 ms. The run fails, and the next one starts from the fetched settings. The two seconds also keep B from cutting off the renewal of a login: with one that ends within five minutes, Claude Code 2.1.346 asks its sign-in service for a new one 34 ms after its start, before it answers `initialize`. A worker that resumes a prompt from the session file sends its request unasked and cannot wait. It is stopped at the reply, and B then runs Claude Code for two seconds with nothing on its stdin (`settle` in `daemon.mjs`).

**In an account pool** the turn goes on with another account. The pool holds A's prompts itself until a worker has initialized with the mod. It tries an account whose worker lacked the mod once more and, with the mod still missing, passes it over for five minutes at a time (`withoutMod` in `accounts.mjs`) and names it once in the log. A worker that takes over a turn after an account switch sends its request unasked too. The pool starts such a worker, or one that resumes a prompt from the session file, only on an account whose Claude Code ran the mod in the last ten minutes and whose login needs no renewal (`trusted` in `accounts.mjs`). Elsewhere a worker that only initializes goes first (`check=true` in the log), which took about 100 ms here.

## What A gets back

Keeping a reminder from the model does not keep it out of the session file or the SDK's messages, so the daemon filters both on their way to A (`client-output.mjs`).

| Output | What the daemon changes | What it preserves |
|---|---|---|
| Transcript on A | Drops the `environment`, `session_context` and `credential_org` rows and the mod's saved answers for them, `session-owner`, API request records, API error records and `gitBranch`. Replaces the recorded `cwd` with A's directory | Message UUIDs, tool calls and results, signatures, costs and timings. A surviving child of a dropped row points to the nearest surviving ancestor |
| SDK stream to A | Clears the initialization reply's account and organization id, removes private paths, directories, plugin details and credential expiry, and reports A's cwd. In startup messages and error text, the login's address, its account and organization ids and B's directories become `[redacted]`. Worker stderr stays on B | SDK control messages, streaming text and thinking, tool payloads, Claude Code's error text, HTTP status and typed errors, Claude Code version |

**What the file holds.** A row the mod left out is still written. On 2.1.321 it can hold the rendered text. On 2.1.346 it says `leftOut: true` and keeps its data: an `environment` row has B's directory, platform, shell and OS version. `credential_org` rows hold the organization's id, and API request records can hold an email. B keeps its file as Claude Code wrote it, and A receives the projection. A's copy keeps the `model` and `date` rows, which hold the model's name and B's date. The same module decodes stream-json as UTF-8 before forwarding it. Claude Code repeats a failure's text in a synthetic assistant message and in the result; both reach A with the known values replaced.

**Error text.** A gets a failure in Claude Code's words. In 17 API failures (401, 403, 429, five kinds of 400, 404, 413, 500, 529 and a dropped connection) on 2.1.321 and 2.1.346, with a login whose address, names, ids, config directory and token were known strings, none of these appeared in a result, a synthetic assistant message, an `api_retry` event or stderr, which stayed empty. They appeared only in the initialization reply and in rows the transcript filter drops. The text is Claude Code's own wording or the API's message after `API Error: <status>`, so B still replaces the values it knows (`redactor` in `client-output.mjs`): the login's address and ids from `.claude.json`, its config directory, the spawn directory and the temporary directory. pi decides from this text whether to try again: its retry patterns look for the `Overloaded` of a 529.

### Alternatives

- **A request-rewriting proxy on B** needs `ANTHROPIC_BASE_URL`, after which Claude Code treats the connection as not first-party unless the internal `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL` is set. The mod's `http.fetch` hook edits the same request inside Claude Code, on its documented extension interface.
- **`--bare` / `CLAUDE_CODE_SIMPLE`** drops the environment reminder, but "OAuth and keychain are never read" in that mode.
- **Describing A to the model through Claude Code**, by recreating A's path on B with mkdir, a mount namespace or bubblewrap, creates shadow folders or needs user namespaces. Platform and OS version stay B's, and git state needs a fake `.git`. pi's prompt already names A's working directory.
- **The SDK's `sessionStore`** loads a transcript on the SDK's machine (A) into a temporary `CLAUDE_CONFIG_DIR`, together with a copy of the credentials with the refresh token removed (`CJ()`/`s9e()` in `sdk.mjs`). That is the wrong machine, and a token that cannot refresh. The daemon does the same steps on B with B's real config.

## Images

The model always gets the image itself. What comes with it:

| Where the image comes from | What the bridge gives Claude Code | What the model gets, local mode | What the model gets, remote mode |
|---|---|---|---|
| A prompt or steer | base64 image blocks in the stdin user message | the image, then `[Image: source: <Claude Code's temp dir>/…/images/N.png]` | the image |
| A tool result: pi's `read` of an image file, or any tool that returns image content | MCP image content | the image, then `[Image: source: <config>/projects/…/tool-results/mcp-….png]` | the image |
| pi history the bridge writes into a session (import, rebuild) | base64 image blocks in the transcript; for a tool result pi still holds unchanged, the block Claude Code recorded, its line included | what was written | what was written |
| An isolated summary query | text only; the bridge leaves images out | no image | no image |

More details:

- **Paths the model has.** For pi's `read`, the path on A is in the model's own tool call. A pasted image in pi's TUI is saved to `/tmp/pi-clipboard-<uuid>.png` on A and its path put in the prompt, and an `@image.png` on pi's command line comes with `<file name="…">` naming the file on A. An image from another tool or an RPC client, with no file named, has no path in remote mode; in local mode the model would have Claude Code's copy.
- **Shrinking.** Claude Code shrinks an image over 2000 px on its longest side and then adds `original WxH, displayed at wxh. Multiply coordinates by k to map to original image.`, in the same line as the path. pi's `read` tool and pi's `@image.png` attachments are already shrunk to 2000 px by pi, which adds the same note itself, so Claude Code rarely shrinks them again.
- **Lines in the transcript.** The line goes into the transcript with the image: in its own record after a prompt, inside the `tool_result` block for a tool. On resume Claude Code sends both again.
- **When an image is left out.** Claude Code's own compaction replaces images with `[image]`, but the bridge turns it off (`DISABLE_AUTO_COMPACT`). In a tool result each image counts as 1,600 of the MCP output limit of 25,000 tokens, and images past the limit become `[Image left out: it did not fit in the tool output limit]`.

**On B.** Both files would be on B, where pi's tools cannot open them, and the paths name B's config directory and spawn directory. In 2.1.308 the save is the only thing that produces the line: when it fails, Claude Code sends the image without it. Before each run the daemon puts an empty file where the session's `images/` folder (under Claude Code's temporary directory, which the daemon sets with `CLAUDE_CODE_TMPDIR`) and its `tool-results/` folder go. The `tool-results/` folder also receives other binary tool output and oversized results. pi's tools return no other binary content, and the bridge's cap keeps text results under Claude Code's 50,000-character threshold; if either still reached that folder, the result would name a path on B, which T13 checks no request does.

Measured on 2.1.308 and 2.1.317 (test T13), with a 3000×2000 prompt image and a tool returning a 3000×2000 image:

- Both images reached the model at 2000×1333.
- The prompt image kept Claude Code's `[Image: original 3000x2000, displayed at 2000x1333. …]` line, without a source.
- No request named any of B's directories, and B kept no image file.

## Claude Code's environment on B

A sends no environment variables, and the daemon refuses a spawn request that has an `env` field. Claude Code inherits the daemon's own environment, without the daemon's token (`CLAUDE_REMOTE_TOKEN`), and with these fixed values on top. None of them describes A:

| Variable | Value | Why |
|---|---|---|
| `ENABLE_CLAUDEAI_MCP_SERVERS` | `0` | the bridge's `CC_CHILD_ENV`: no claude.ai connectors |
| `DISABLE_AUTO_COMPACT` | `1` | `CC_CHILD_ENV`: pi owns compaction |
| `CLAUDE_CODE_ELEGANT_MEADOW` | `0` | `CC_CHILD_ENV`: disables request recording; the client filter also removes existing request records |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `1` | `CC_CHILD_ENV` |
| `CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS` | `1`, or `0` for an inline prompt or account recovery | `CC_CHILD_ENV`. `0` lets Claude Code resume an interrupted turn regardless of age |
| `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` | `1` for an inline prompt or account recovery, otherwise unset | what the bridge sets for a prompt it wrote into the session file (#274); the daemon's own value is removed, as the bridge removes pi's |
| `CLAUDE_CODE_RESUME_PROMPT` | `[pi-claude-bridge] Continue the interrupted turn.` for an inline prompt or account recovery, otherwise unset | the text Claude Code adds to a turn it resumes; the mod removes this marker from the request (see "What the model reads"). The daemon's own value is removed |
| `CLAUDE_CODE_SILENT_TURN_REMINDER` | `0` | `CC_CHILD_ENV` |
| `CLAUDE_CODE_TOTAL_TOKENS_REMINDER` | `off` | `CC_CHILD_ENV` |
| `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` | `16384` | `CC_CHILD_ENV` |
| `ENABLE_TOOL_SEARCH` | `false` | every request lists pi's tools in full. With tool search Claude Code adds a `DeferredToolPlaceholder` tool and a reminder that names the tools it holds back |
| `CLAUDE_CODE_ENTRYPOINT` | `sdk-ts` | Agent SDK 0.3.321 sets it on every spawn; it is in Claude Code's User-Agent |
| `CLAUDE_AGENT_SDK_VERSION` | `0.3.321` (`--agent-sdk-version`) | the SDK sets it on every spawn; it is in the User-Agent as `agent-sdk/<version>`. It is B's setting, matched to the SDK version the bridge pins |
| `CLAUDE_CODE_SDK_READS_SESSION_STATE` | `1` | the SDK sets it on every spawn; Claude Code then emits `session_state_changed` events, which the SDK on A uses to end a run |
| `CLAUDE_CODE_TMPDIR` | `--tmp-dir` (default `/tmp/claude-remote-<uid>/tmp`) | Claude Code saves prompt images there; the daemon blocks that save and removes a session's folder with the session (see "Images") |

A's `TZ` and `LANG` are not passed either, so the locale is B's. So would the date be, which the mod keeps from the model. Passing any variable from A would need a dedicated spawn-request field; none is needed for Claude Code to run correctly.

**B's own settings.** Claude Code on B loads no settings file and none of the instructions, rules, skills, agents or commands in B's config directory (`--setting-sources=`). With `--setting-sources=user`, as a local bridge child uses, and hooks in B's `settings.json` that echo a marker:

- the `SessionStart` and `UserPromptSubmit` hooks ran on B for every remote prompt, and their output reached the model;
- A's transcript received the output and the hook command lines, and A's SDK received the output as `hook_response` events;
- B's `rules/*.md` reached the model when B's config directory was not named `.claude`, because the bridge's exclude pattern is `**/.claude/rules/**`;
- Claude Code's startup message on A listed B's custom skill, command and agent names.

With no setting sources none of these appear (test T15). OAuth login needs no settings file. Anything else Claude Code needs on B, such as a proxy or Bedrock and Vertex variables, goes in the daemon's own environment; an `apiKeyHelper` is not available. Managed (policy) settings still apply, as they do for any Claude Code on B.

## Claude Code's command line on B

A sends no arguments. The spawner reads four values from the command line the SDK built on A, and from the SDK's environment only `session.inlinePrompt`, and sends only those:

| Field | Values | Reason |
|---|---|---|
| `kind` | `provider` or `summary` | The two query types use different fixed flags: setting sources, saved session or not, `--max-turns=1` |
| `model` | `claude-[a-z0-9-]+` with an optional `[1m]` | You choose the model in pi, and the bridge decides whether to ask for 1M context |
| `thinking` | `low`, `medium`, `high`, `xhigh`, `max` or `off`; absent for Claude Code's default | pi's thinking level |
| `session` | `{ resume?, sessionId?, forkAt?, inlinePrompt? }`: UUIDs, and `inlinePrompt: true` with a lone `resume` | The bridge's session sync: resume, fork, or start fresh; `inlinePrompt` when the session file ends with the turn's prompt |

`claudeArgs()` in `protocol.mjs` produces the same flags, in the same order, as Agent SDK 0.3.321 does from the bridge's options:

```
normal query:  --output-format stream-json --verbose --input-format stream-json
               [--effort=<level> | --thinking=disabled] --model=<model> [--resume=<id>]
               --tools= --setting-sources=user --strict-mcp-config --permission-mode=bypassPermissions
               --include-partial-messages [--fork-session --resume-session-at=<id>] [--session-id=<id>]
               --replay-user-messages [--await-initialize] [--thinking-display summarized]
               --settings {"autoMemoryEnabled":false,"claudeMdExcludes":[...],"includeGitInstructions":false,"outputStyle":"default"}
summary query: --output-format stream-json --verbose --input-format stream-json [--effort=<level> | --thinking=disabled]
               --max-turns=1 --model=<model> --tools= --setting-sources= --strict-mcp-config
               --no-session-persistence --settings {"autoMemoryEnabled":false}
```

The spawner runs the same function on the values it read and compares the result with the SDK's command line. Any flag left over or missing fails the query on A before anything is sent. A bridge or SDK change to the flags therefore stops remote runs until `claudeArgs()` is updated, instead of being dropped silently (test T10). The debug log path is the only flag skipped on purpose: it names a file on A.

Two bridge settings change these flags: `autoMemoryEnabled: true` and `strictMcpConfig: false`. Neither can apply on B: auto memory would be kept on B for every project at once, and MCP servers from Claude Code's config would run on B. In remote mode the bridge drops them, together with `pathToClaudeCodeExecutable`, and pi shows a warning at session start. `tests/unit-remote.mjs` sets all three, builds a provider query through the real SDK, and checks that the spawner accepts its command line; with the settings kept, it fails on the `--settings` value and the missing `--strict-mcp-config`. Two more settings change the flags: `disableAllHooks: true` (the `--settings` value) and `userSettings: false` (`--setting-sources=`). The bridge drops both without a warning, since B loads no settings file either way and the mod's hooks must keep running. The same test sets them; with either kept, the spawner refuses the command line.

On B a normal query gets `--setting-sources=` instead of `--setting-sources=user`, so B's own Claude Code settings stay out. The `--settings` values still apply; auto memory, for one, stays off. The daemon adds `--plugin-dir <bundled context-mod>` to every query. It gives fresh sessions and isolated summaries `--session-id=<id>`; summaries also have `--no-session-persistence`.

**System prompt.** The bridge sends pi's prompt as `initialize.systemPrompt`, and a summary query sends its own prompt there. B makes that the whole prompt for every client (`stdinOnB` in `daemon.mjs`). Text in `initialize.appendSystemPrompt`, which an older bridge sends for Claude Code's preset to go in front of, moves to the end of `systemPrompt`. A request with neither gets an empty prompt, since Claude Code would otherwise use its own. Every provider worker has `--system-prompt-snapshot off`, so a session runs with the prompt of the current query and never with one it saved.

**Account recovery.** A worker that takes over an interrupted turn has Claude Code resume it from the session file, with the resume variables and `--await-initialize`. The file can end with a tool result, and a continuation sent on stdin would get the synthetic reply described below in front of it. If the client registered `custom-tools`, B declares that SDK server in `--mcp-config` on recovery: on 2.1.321, a resumed user prompt could otherwise reach the API without its tools even with `--await-initialize`.

**A prompt in the session file.** After a tool result, an aborted tool call, a restart or a compaction, a prompt sent on stdin follows another user record, and Claude Code puts a synthetic "No response requested." reply between the two (#274). The bridge then writes the prompt into the session file instead and has Claude Code resume it, which it says in the SDK's environment (`CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`). The spawner sends that as `session.inlinePrompt`, and B sets the resume variables (see the table in "Claude Code's environment on B") and passes `--await-initialize`, without which Claude Code can send the resumed request before pi's tools are registered (#306). Agent SDK 0.3.308 already emits that flag in some cases, so each tested Claude Code accepts it. B refuses the run when the file does not end with a user record, since Claude Code would then wait for a prompt on stdin that A does not send (test T24).

## What A exposes to B

**Once per run:**

- The token, in the `Authorization` header of the upgrade request.
- `kind`, `model`, `thinking`, `session`: the four request fields.
- `a.snapshot.workingDirectory`: A's resolved directory, which can include a username. An older bridge also describes A's machine there (Git, platform, shell and OS fields); the daemon checks their types and ignores their values.
- `have` (resume and fork only): the SHA-256 of A's copy of the session.
- The session file kept on A, only when B lacks a matching copy. It holds:
  - every prompt, reply, thinking block, tool call and tool result so far;
  - model, date, costs and timings. A session that a local Claude Code recorded also holds that machine's environment and its login's email and account records, until the session's first turn through the daemon replaces the file;
  - A's working directory in each record's `cwd` field.

**Claude Code's stdin, during the run:**

- The `initialize` request:
  - pi's whole system prompt: its tool list and rules, the paths of pi's documentation on A, AGENTS.md/CLAUDE.md contents with their absolute paths on A, the skills list with skill file paths on A, extension sections, and A's working directory;
  - pi's tool list: names, descriptions and input schemas.
- Each prompt and each steer, as text and images.
- Each tool result: the output of pi's tools run on A (file contents, command output, paths). A result cut by the 50,000-character cap names the file on A that keeps the full text.
- Control messages: interrupts on abort, then stdin close and the kill signal.

The daemon checks each line against the list in "What the daemon lets through on stdin".

**Connection metadata:** A's IP address, seen by the reverse proxy on B (with `ssh -L`, B sees the SSH session instead), and timing: when turns start and how long tools run on A.

**Not sent:** environment variables (including `TZ`, `LANG`, `PATH`, `HOME` and any exported keys), the SDK's command line, debug log paths, and any file other than the session transcript.

B keeps what it receives: the session files stay on B's disk after the run (see "Stored sessions on B").

The working directory in the spawn message is for the transcript and SDK stream. It can also appear independently in pi's system prompt or a tool result. B never uses it as the worker's spawn directory.

## The connection

Claude Code's output, including the tool calls pi runs on A, comes back over this connection, so both ends check it.

- **Reaching B.** The daemon speaks plain `ws://` on the address `--listen` gives, or on a Unix socket. A accepts `ws://` to any address, directly or through an `ssh -L` tunnel (test T18), `ws+unix://` to a socket, and `wss://` to a TLS reverse proxy on B in front of the daemon. Plain `ws://` carries the token and everything else unencrypted, and A cannot tell B from whoever answers at the address. Whoever can reach the daemon's port can also keep pi out: connections that have not shown the token count toward the daemon's connection limit (`--max-runs` plus 32) for up to 10 seconds each. Measured with `--max-runs 1`: with 33 idle connections open, a client with the token got `socket hang up`. The daemon also logs every connection it refuses. A socket in a directory other users cannot change keeps them out, and a TLS proxy passes on only complete requests, which the daemon answers at once. A checks the proxy's certificate as any Node TLS client does: trusted by the system's authorities (or `NODE_EXTRA_CA_CERTS` for a private CA) and naming the host. Test T21 runs a turn through nginx, and a connection to a name the certificate does not list fails before anything runs.
- **Unix sockets.** Any user on a machine can listen on a loopback port that nothing holds: B's port while the daemon is down, or the near end of the ssh tunnel on A while ssh is down. Whoever connects there sends that user the token, and on A the impostor's answers would drive pi's tools. A socket in a directory only its user can change cannot be taken that way. That depends on where the socket is, and neither side checks it: a socket in a directory other users can write to, such as /tmp, is as open as a loopback port. With `--listen unix:/path/to/socket`, the daemon creates the socket's directory if it is missing, makes the socket mode 600, removes it when it stops, and takes over a socket left by a daemon that died but not one that still answers. ssh forwards between sockets (`-L /path/on/A.sock:/path/on/B.sock`) and creates its end with mode 600. Test T23 runs a turn over a socket, and stops and restarts daemons on one.
- **Who gets a WebSocket.** The daemon checks the upgrade request before upgrading and answers with an HTTP status otherwise: `401` without the token (checked first, so a client without it learns nothing else), `403` with an `Origin` header (a browser; the bridge sends none), `404` for another path, `400` without the subprotocol `claude-remote.v1`, and `503` when `--max-runs` runs (default 8) have not ended. A request that is not an upgrade gets `401`, or `426` with the token. Before the token is checked, a client gets Node's header limit (16 KiB) and 10 seconds to send its request, whether it sends slowly or nothing at all, and room for 32 such connections beside the runs. Node alone keeps a connection that sends nothing, and checks its request timeouts only every 30 seconds (test T16).
- **After the upgrade.** The spawn message must come within 10 seconds. When B asks for A's copy of the session, its first KB must come within a minute, and then at least 1 KB per 10 seconds. Stdin, `stdin-end` and `kill` come only once Claude Code runs, so B holds nothing for one that has not started; before that, A stops a run by dropping the connection, and an abort while its copy is on its way ends the run there and starts nothing on B (test T19). A message that fails (JSON that does not parse, an unknown type or channel, a kill signal other than `SIGTERM` or `SIGKILL`, a transcript B did not ask for, stdin before Claude Code runs, a request field that is not allowed) ends its connection with an `exit` message giving the reason and close code 4000; the daemon keeps serving the others (test T16). A message may hold up to 1 GiB, and a larger one closes the connection with 1009, but a session file can be at most about 512 MiB: B reads it as one string, and Node's strings stop there. Past that, the run fails with Node's error about the string length.
- **Keepalive and slow links.** Both ends ping every 20 seconds (`--keepalive-seconds` on B) and drop a connection from which nothing at all came for a whole interval; B then stops that run's Claude Code (test T19). Any bytes count, so a message that takes longer than the interval to arrive keeps the connection. An interval in which a side was not reading does not count against the other side, nor, for up to a minute, one in which its ping waited behind its own unsent bytes: a peer that is gone leaves those bytes unsent for good, and TCP takes about 15 minutes to give up on them, while a live peer pings within the minute (A every 20 seconds, B every `--keepalive-seconds`, at most 30; test T16). Session files go in 1 MiB fragments, each once the one before has left. ws compresses a message whole before its first byte goes out, and holds pings and pongs until then: that took 2 seconds for a real 91 MB session file and 8 seconds for 381 MB, and A's copy of a 500 MB session used to fail B's wait for it. In fragments the copy starts at once, and the 500 MB copy reached B, which started Claude Code after 13 seconds. B closes the connection only once its `exit` message has left, since closing starts a 30-second timer that would cut off what is still unsent. When A drops a silent connection, its error says so (`the remote daemon at … stopped answering: nothing came from it for … seconds`); B logs the connections it drops. Test T19 sends A's copy of a 1.2 MB session through a link that passes 200 KB a second while the daemon pings every second; T17 checks that A answers a ping while its copy of a session is on its way, and T19 that a fork of a 2 MB session comes back whole. The pings also keep proxies from closing a connection that is quiet during a long tool call.
- **A run that went quiet.** A connection that died without closing, such as an ssh tunnel that went away, stays open on B until the keepalive drops it, and its run holds its session until then. A runs one query per session at a time, so A's next run of that session means A has given up on the old one. B pings the old run's connection: if nothing comes back within 5 seconds, B stops that run (its Claude Code gets SIGTERM, and its session file is kept as after any run) and starts the new one; if the connection answers, the new run is refused (`session in use by another run`). The bridge's next turn after a failed one forks from the same session, so it meets the old run. Measured with an SDK turn whose connection was cut mid-run: the next turn used to fail for 40 seconds with that refusal, and now starts after 5.4 seconds (test T22).
- **Backpressure.** B holds Claude Code's output while more than 8 MB waits for A, and A stops reading while the SDK is behind on that output. A line for Claude Code's stdin waits until Claude Code reads it.
- **Compression.** Messages are compressed (permessage-deflate). For the 5-prompt measurement in one pi process (Claude Haiku 4.5, read and bash tools, a counting relay between A and B), the connection carried 144 KB with compression and 507 KB without: 31 KB up and 113 KB down, against 66 KB and 440 KB. Per prompt that was 18–48 KB instead of 59–151 KB.
- **Failures.** When a run fails outside Claude Code, A reports it as Node reports a process that could not start: an `error` event, and no `exit`. The Agent SDK then shows the reason, for example `Failed to spawn Claude Code process: the remote daemon at ws://127.0.0.1:7878 refused the connection: 401 Unauthorized; check the token`. This covers a daemon A cannot reach, an HTTP refusal (with a hint for 400, 401, 404, 502 and 503), a run the daemon stops (its `exit` message names the reason: a refused stdin message, Claude Code that could not start, a session file B could not send back, a new run of the session that replaced it), a connection that dropped or went silent, and a session file A cannot store or did not get: a turn that ended well always brings one back. The SDK adds stderr only to processes it starts itself, and the bridge always passes its own spawn function, so each of these used to read `Claude Code process exited with code 1`. The prefix is the SDK's, also for a run that failed after Claude Code started. An exit of Claude Code itself is still an exit (tests T10, T11, T16, T17, T20, T21 and `tests/unit-remote.mjs`).
- **What A accepts back.** A stores only the session file the run was asked to write: the resumed session, the fork's new id or the new session's id. A file for another session, or an id that is not a UUID, fails the run, and so does a file part whose length does not match what `exit` gives. A sends its copy of a session once, and only for a run that resumes one, since a B that kept asking would have A queue the whole file each time. Anything B sends after the run has ended is ignored; written to the ended streams, it would throw outside any handler, which ends pi (test T17). B drives pi's tools through Claude Code's tool calls in any case, so A depends on reaching the real B. A B that misbehaves can still take much of pi's memory: one message may hold 1 GiB, and Claude Code's output has no limit.

## Data flow per run

| Bridge decision | Request | Daemon on B | Returned to A |
|---|---|---|---|
| clean start (row 1) | `session: { sessionId: X }` | run `--session-id X` | X, whole |
| reuse (row 4) | `session: { resume: X }`, `have` | run B's copy of X | new lines of the client copy, or the full file if the prefix changed |
| a transcript the bridge wrote: import, rebuild, prefix-write (rows 2, 3, 5, 7) | `session: { resume: X }`, `have`; then X after `need` | write X with B's cwd; run `--resume X` | as above |
| the same, ending with the turn's prompt (rows 5 and 7 after a tool result) | `session: { resume: X, inlinePrompt: true }`, `have`; then X after `need` | as above, then run `--resume X --await-initialize` with the resume variables | as above |
| fork (row 6) | `session: { resume: P, sessionId: X, forkAt: U }`, `have` | run B's copy of P with `--fork-session` | X, whole (P is unchanged on A) |
| isolated summary | `kind: summary`, no session | run `--session-id T --no-session-persistence`; clean up T | nothing |

Claude Code's normal global state in B's `~/.claude` (for example the project entry for the spawn directory in `~/.claude.json`) is updated as for any run.

## Stored sessions on B

After a provider run, B keeps the private session under `<cache>/projects/<spawn directory>/` and a note in `<cache>/claude-remote/<spawn directory>/<id>.json`. For a single login the cache is B's Claude config directory. For a pool it is `<real-spawn-cwd>.sessions`, separate from each account's working copy.

The note records the hash and length of A's filtered copy, B's file length, A's working directory and, for a pool, the last account when known.

**A resume.** The spawner hashes its copy and sends the hash as `have`. B reuses its file when the note matches that hash, A's directory and B's file length. Otherwise B requests A's copy with `need`. After the run, B filters the file, compares the prefix of the filtered bytes with A's copy by length and hash, then writes a new note. A atomically installs the suffix appended to its copy or a complete replacement. A copy that holds rows the filter drops gets the replacement: its prefix no longer matches.

**Nothing irrelevant reaches A:**

- A hash match proves A has the bytes the daemon previously returned for this session. B uses its dedicated project directory and never resumes one of its other Claude Code projects.
- B returns only the requested session's filtered copy. A fork returns the new session and leaves A's parent file alone.
- A session holding a marker string stayed in the same project directory while later sessions ran; the marker appeared in none of their API requests (test T12). A record whose parent was the last reply of another session B held did not pull that session into the request.
- A run whose result never reached A (a dropped connection, pi exiting mid-run) leaves B's copy ahead of A's. The next resume does not match, so A's copy replaces B's and B's records of the lost turn never reach the model (test T12). The bridge's next turn keeps A's records up to the lost turn and writes the rest from pi's history.

**Housekeeping.** A note exists only between runs: the daemon removes it when a run starts and writes it when the run ends, so a run that dies leaves a file without a note. At start and every 6 hours the daemon removes files without a note, notes without a file and notes unused for `--keep-days` (default 30). Removing a session also removes its folders in B's project directory, under Claude Code's temporary directory and in `~/.claude/session-env/`. A second run on a session that another run holds replaces that run when its connection no longer answers, and is refused otherwise (see "A run that went quiet"). The notes folder is created again whenever a note is written, so removing `~/.claude/claude-remote/` while the daemon runs only drops the stored copies (test T20). Only one daemon at a time may use a spawn directory: a second one would sweep away the first one's running sessions, which have no note yet. The daemon holds `<spawn directory>.lock` while it runs, and removes it when it exits or gets SIGTERM, SIGINT or SIGHUP. Before every run and every 6 hours it refreshes the lock's times, which a /tmp cleaner goes by, and puts the lock back if something removed it. A second daemon on the same directory does not start. A lock left by a daemon that died is taken over, and so is one written before the last reboot, since the lock names the boot as well as the pid and a pid from an earlier boot may belong to any process now; of two daemons that take over the same one at once, the one whose lock is gone half a second later stops (tests T18, T19 and T20).

**What it saves.** A normal resume sends only the hash for its session and receives the appended client records: in the 5-prompt measurement above, each prompt after the first moved 18–33 KB in all, and the amount does not grow with the session. A new pi process continues from a fork of the last session (the bridge's row 6), so its first prompt downloads the whole new file.

## Code

The package `pi-claude-bridge-remote` (`remote/`, an npm workspace of the bridge, not published to npm; its only dependency is `ws`):

- `daemon.mjs` (`claude-remote-daemon`) runs on B. It handles the WebSocket server and its checks, request checks, Claude Code's command line and fixed environment, the stdin allowlist, stored sessions and their notes, blocking image saves, returning transcripts and relaying SDK messages.
- `spawner.mjs` is the `spawnClaudeCodeProcess` for A. It turns the SDK's command line into the four request fields, with `session.inlinePrompt` from the SDK's environment, sends them with A's working directory and the hash of A's copy (the copy itself when B asks), and stores the returned lines before emitting `exit`/`close`. A failure outside Claude Code becomes an `error` event that names the reason. It stores only the session file the run asked for.
- `context-mod/` is the Claude Code mod that removes what Claude Code adds to a conversation: hooks on its prompt parts and on its requests to the API. `client-output.mjs` checks worker startup, filters SDK and transcript data, replaces known private values in startup messages and error text, and repairs parents when records are dropped.
- `accounts.mjs` and `pooled-process.mjs` handle scheduling, cooldowns and worker replacement.
- `protocol.mjs` has the subprotocol, the messages and channels, the request fields, keepalive, sending session files in fragments, `claudeArgs()`, Claude Code's fixed environment, the resume marker and Claude Code's project-directory naming.
- `test/`: `e2e-mock.mjs`, `e2e-pool.mjs`, `mock-api.mjs`, `pi-e2e.sh`, `run-int-remote.sh`.

In the bridge, `src/`:

- `config.ts`: `provider.remote` (`url`, `token` or `tokenFile`), or `CLAUDE_BRIDGE_REMOTE=<url>` with `CLAUDE_BRIDGE_REMOTE_TOKEN`; and the provider settings remote mode drops.
- `query-process.ts`: takes an injected spawn function. It still waits for `close`, which a remote process emits after its transcript is stored.
- `index.ts`: creates the remote spawner from config and uses it for provider queries and summary queries. In remote mode it sets `verbatimPrompts`, caps tool results, and warns about the dropped settings.
- `remote-results.ts`: the 50,000-character cap.

## Validation details

**`node remote/test/e2e-mock.mjs`** runs the daemon under `bwrap --dev-bind / / --tmpfs <parent of A's checkout>`. A's project is absent on B. The two sides use separate Claude config directories.

- T1 fresh turn: pi's prompt is the whole system prompt. No environment, date or account reminder reaches the model. A receives its own cwd and no private records. B keeps a separate session and note.
- T2 resume with a tool call on A: the model sees the result and keeps the first turn's prefix. B reuses its file and returns the appended client records. Both copies keep the same message UUIDs and A's parent links resolve.
- T3 fork: stored as a new session; the parent is untouched; the cut-off turn is dropped; B ran its copy of the parent and returned the new file whole.
- T4 the remote Claude Code's environment, read from `/proc/<pid>/environ`: none of A's variables (A set `TZ`, `LANG`, a sentinel and `DISABLE_AUTO_COMPACT=0`), B's fixed values present, and the daemon's token absent. Then abort while the API call is in flight: Claude Code was killed (exit 143) and every file B keeps has its note.
- T5 a transcript imported from pi history resumes without reminders about B.
- T7 isolated summary query.
- T8 `@path` (relative and absolute) never reads B's files and a slash command never runs B's custom command, even when A leaves out `verbatimPrompts`. With the daemon's marking removed, the same checks fail: both files were read and the command ran.
- T9 the daemon refuses spawn requests carrying `args`, `env`, `cwd` or any other unknown field, a model id with extra text, an unknown thinking level, a path as a session id, missing cwd or unknown fields in or beside the snapshot, a resume without `have` or `have` without a resume, a `have` that is not a SHA-256 digest, an `inlinePrompt` that is not `true` or comes without a resume, and a first message that is not a spawn request.
- T10 a captured bridge command line (with a debug path) becomes the four values without the path; an extra SDK flag fails the query on A, with the flag named in the error the SDK reports, and never reaches B. With `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` in the SDK's environment the request gets `session.inlinePrompt`, and the command line must then hold `--await-initialize`: one without the other fails on A.
- T11 after a valid `initialize`, each of these ends the run, and the daemon's `exit` message names it: `bash_command`, `mcp_set_servers` with a stdio server, `update_environment_variables`, `read_file`, `set_cwd`, `keep_alive`, `initialize` with `plugins` or with `hooks`, a prompt with an `origin` field, and a permission answer that adds a directory to user settings. The `bash_command` and the MCP server would each have created a file on B; neither file exists. Through the SDK, a `setModel()` call while Claude Code waits for the API ends the run, and the error names the refused `set_model` request. T1–T8 cover what the bridge does send, including a tool call, an abort and a summary query.
- T12 stored sessions: after a run whose result A drops (A's file is put back), the next resume sends A's copy, and the lost turn's prompt reaches no request; the turn after that runs B's copy again. A session holding a marker stays in B's project directory while 4 later runs of another session go on, and the marker appears in none of their requests.
- T13 images: a prompt with a 3000×2000 image whose text makes the mock call a tool that returns another. Both images reach the model at 2000×1333; no request names B's directories or holds `[Image: source:`; the prompt image keeps Claude Code's resize note; B has no image file.
- T14 a transcript whose first record names a missing parent: Claude Code resumes the chain without reminders about B.
- T15 hooks in B's `settings.json`, a rule and a skill in B's config directory: no request, SDK message or returned transcript holds their text or name, and the hook did not run.
- T16 requests without the token, with a wrong token, with an `Origin` header, to another path and with another subprotocol get 401, 401, 403, 404 and 400 and never a WebSocket; plain requests get 401, or 426 with the token. JSON that does not parse, a `kill` asking for `SIGSTOP`, an unknown message type, an unknown channel, no spawn message within 10 seconds, stdin where the daemon asked for A's copy of a session, and a copy that stops after its first piece each end their connection with the reason and close code 4000; a frame announcing 2 GiB closes with 1009. Where none of the copy comes, the daemon gives up after a minute, and a side whose ping waits behind its own unsent bytes, toward a peer that stopped reading, drops that peer after a minute (both checked at the end of the run, so the other tests go on meanwhile). A TCP connection that sends nothing is closed after 10 seconds. The daemon then serves the next turn. A turn with a wrong token, and one to an address where no daemon listens, fail with an error that says so.
- T17 a fake B receives just A's cwd in the snapshot. It returns another session's file, then a relative path as the id: A stores neither and fails the run. It asks for A's copy twice, and in a run that resumes nothing: A sends the copy once and fails both runs. It ends a turn without a session file: A fails it. It asks for A's copy of an 8 MB session and pings at once: A's pong comes before the copy has, since the copy goes in pieces, and the copy arrives whole. After the run ends it sends output following a bad message, and a second `exit`: no error escapes, and the stored file keeps what came with the first `exit`.
- T18 A takes `ws://` to an address other than loopback, and B tries to listen on one (192.0.2.1, which this machine does not have, so the listen fails). The daemon refuses an option it does not know (the removed `--token`); every daemon in the test gets `--listen=…`, and one listens on `[::1]` (skipped without IPv6 loopback). A second daemon on the main daemon's spawn directory does not start.
- T19 a second daemon, with the token from `--token-file`, `--max-runs 1` and `--keepalive-seconds 1`, which starts over a lock on its spawn directory written before a reboot, whose pid another process has now: a second connection gets 503 while one session runs, and a client that stops reading, so answers no ping, is dropped within 2 seconds and its Claude Code stopped. Through a relay that passes 200 KB a second each way: an abort 1 second into A's copy of a 2.7 MB session leaves the daemon with a free slot 3 seconds later and nothing started, and A's copy of a 1.2 MB session, about 5 seconds on its way while A's answers to the daemon's pings wait behind a piece of it, keeps the connection and the turn completes. On the main daemon, a fork of a session holding 2 MB of text in a script of three bytes a character comes back whole.
- T20 the daemon recreates deleted directories, lock and notes, rejects unsafe paths, takes over a dead daemon's lock and removes its lock on SIGINT. A worker in safe mode fails before inference. A gets a useful error when the executable is missing; the path and worker stderr stay on B.
- T21 nginx terminating TLS in front of the loopback daemon, with a certificate for 127.0.0.1 added to Node's trusted certificates: a turn runs through it, and the same proxy reached as `localhost` fails the hostname check, named in the error, and nothing runs. Skipped when nginx is not installed.
- T22 on the main daemon: a client holds a session's run; a second run of that session is refused while the first one's connection answers pings, and once that client stops reading, a third run replaces it within 15 seconds (about 5 here).
- T23 a daemon listening on a Unix socket in a directory only this user can enter: a turn runs over `ws+unix://`, and the socket has mode 600. After a daemon on the socket is killed, the next one takes over the socket it left; a third on the same path does not start while that one runs; stopped with SIGTERM, a daemon removes its socket.
- T24 a session file whose last records are a tool call, its result and a prompt, resumed with the bridge's environment and `--await-initialize`: one request reached the API, holding the prompt once, the tool result, pi's system prompt and tools, and no "No response requested."; A got Claude Code's replay of the prompt, and its copy holds the prompt once with the answer after it. A request with `inlinePrompt` for a file that ends with an answer is refused. With the daemon's resume variables removed, no request reaches the API and the first two checks fail.

The test also checks every captured request for Claude Code's reminders, and SDK frames and transcripts for B's paths.

**`node --test remote/test/e2e-pool.mjs`** uses isolated dummy OAuth logins and a local mock API. It checks account switches, tool calls and results, initialization frames, an API error's text, accounts whose Claude Code starts without the mod, summaries and cached resumes.

- **What the model reads.** Every run's requests must hold pi's prompt alone after the billing header, pi's tools alone, and no text of Claude Code's in the messages; on 2.1.346 also no identity line and no resume marker. Separate tests cover a bridge that sends the preset form, a run without a prompt, a request that Claude Code sends again after a dropped connection, a message sent mid-turn, and the log's one line per removal.
- **After a switch.** On 2.1.346 the request that resumes a turn must have the same messages as the rejected one, after a tool result and for a prompt resumed from the session file.
- **The date.** One test runs the second turn on a daemon whose time zone puts it on a later date, and finds neither date in a request.
- **A session recorded without the mod.** One test starts with a file written by Claude Code without the mod, resumes it through the daemon from a Git checkout with a distinctive branch name, then uploads the filtered copy to a second daemon. It checks the original question, session ID and parent links, and checks for account IDs, email, paths and the branch on the client.

### Real requests

Recorded on 2026-12-16 with `diag/capture-proxy.mjs` between Claude Code 2.1.346 and the API. A ran pi 1.10.0 with its usual extensions, and B a pool daemon whose accounts were copies of one Team login without its refresh token. 20 requests reached the API, 19 on Mythos 5.2 and 1 on Opus 5.5. The proxy answered three more itself with a 429, to make the daemon switch accounts.

| Run | Requests | Result |
|---|---|---|
| A fresh turn on Mythos 5.2, from this bridge and from an older one that sends the preset form | 2 | `system` is the billing header and pi's prompt (about 12,600 characters), `tools` are pi's 13, and `messages` are the prompt and the empty `system` message with the effort. The two requests differ in the billing header's values and in one path inside pi's prompt, since the two pi processes had different agent directories |
| The same on Opus 5.5, from the older bridge | 1 | The same shape |
| A turn with a tool call | 2 | The second request adds the tool call and its result, and nothing else |
| A message sent mid-turn, through the Agent SDK as the bridge sends a steer | 3 | The message arrives after the tool result as `The user sent a new message while you were working:` and the message's text. The model did what it said |
| A 429 on the request after a tool result | 2, and 1 from the proxy | The second account's request has the `messages`, the `tools` and the prompt of the rejected one, and the model finished the turn |
| A 429 on a turn's first request | 1, and 1 from the proxy | The same |
| A 429 while the other account was cooling down | 1, and 1 from the proxy | The run failed with `Claude quota exceeded: rate limit (retry-after-ms=74022)`. pi-limits-wait waited, and its retry was served |
| A session recorded with Claude Code's system prompt and its model reminder in the requests, then resumed through this daemon. Done three times, twice with the recording daemon's files replaced in place | 6, of which 3 recorded the sessions | The resumed request has pi's prompt alone and no reminder, and the model recalled a word from the first turn |
| The first of those sessions, next turn from this bridge | 1 | The bridge imported the conversation into a new session, since its prompt digest had changed, and the model recalled the word |
| An older bridge that also describes A's machine in its spawn request | 1 | The same request shape as from this bridge |

17 of these requests went through this daemon. In them, and in the three that the proxy answered, a search of the system prompt after the billing header, the tools and the messages found no identity line, no "Claude Code", none of the login's email, names and ids, none of B's directories or its host name, no environment reminder, no date, no tool search, no resume text or marker, no mid-turn paragraph and no `<system-reminder>` tag. The only line that names the model is pi's own. A's copies of the 15 session files held none of the login's values and none of B's directories.

### Other scripts

**`remote/test/pi-e2e.sh`** runs real pi with this checkout over three turns. The second turn has pi's bash tool run on A, and the third switches model, which makes the bridge rebuild the transcript. That covers the clean-start, fork and rebuild paths. With `REAL=1` it sends real requests through `diag/capture-proxy.mjs`. Against the mock API:

- **2.1.321 and 2.1.346:** the three turns completed. Their four requests held pi's prompt, pi's two tools and none of Claude Code's reminders; on 2.1.321 the identity line was in front of the prompt.
- **Tool-result cap (2.1.346):** pi's bash returned 51,264 characters, its own truncation note included. The model got 49,814 characters inline: the start, the cap's note naming the file on A with the full text (`/tmp/pi-claude-bridge-<random>.txt`, mode 0600), and the end with pi's note. After the model switch, the rebuilt transcript carried the same capped result. Without the cap, Claude Code would have shown a path on B.

**`remote/test/run-int-remote.sh`** runs the bridge's integration tests in remote mode on the real API, with the daemon in bubblewrap as in `e2e-mock.mjs`.

## Limitations and risks

- **Claude Code versions and policy.** The daemon requires mods and refuses workers without the startup signal. A Team or Enterprise login, and any login on a machine with managed settings, needs the organization's settings to leave Claude Code's guard out (README.md). The signal checks that the mod ran at startup. It cannot prove that every later hook runs, and a later Claude Code can add text in a way the mod does not cover. The daemon's log names what the mod removed. Recheck actual request bodies, SDK messages and transcripts against the mock API when updating Claude Code.
- **Request edits need a newer Claude Code than the SDK bundles.** 2.1.321, which Agent SDK 0.3.321 bundles, sends no request that a mod edited. Its requests keep the identity line, and a session's requests keep the resume marker from a resumed turn on. Run 2.1.346 on B.
- **Filter scope.** The mod removes what Claude Code adds, and the filters for A cover known metadata fields. None of them searches user prompts, model answers, tool payloads or project instructions for sensitive text. A path or email deliberately included there stays visible.
- **B owns the command line.** A bridge or SDK change to the flags makes the spawner refuse remote runs until `claudeArgs()` is updated in the package, and the daemon's `--agent-sdk-version` has to follow the SDK the bridge pins.
- **No date.** Nothing tells the model the date: Claude Code's reminder is removed, and pi's prompt has none. A conversation that depends on the date has to state it.
- **Where Claude Code saves images.** The suppressed path line depends on the save locations of 2.1.308 (also checked on 2.1.317). If they move, the path line comes back. Nothing reports that at runtime, but T13 fails.
- **A tool-result image that Claude Code shrinks loses its note.** With the save blocked, Claude Code sends such an image without `original WxH, displayed at …`. pi's read tool shrinks images and adds the note itself, so this affects only tools that return images over 2000 px.
- **The stdin allowlist follows the bridge and the SDK.** A bridge feature or SDK update that sends a new message, control request or `initialize` field (for example `hooks`, `agents`, or an SDK that starts sending `keep_alive`) makes the daemon stop those runs until the list is extended. Answers to MCP elicitation and permission requests are refused too; the bridge's settings produce neither.
- **What the allowlist does not cover.** The content A is allowed to send still reaches the model and Claude Code: the system prompt, pi's tool definitions and results, and prompt text. Claude Code's own tools stay off (`--tools=`), so that content cannot make Claude Code act on B, but a token holder can still spend B's subscription, up to `--max-runs` sessions at a time.
- **No `@path` expansion in remote mode.** The model sees the path text and can read the file with pi's read tool. A file that a local Claude Code read for such a mention is a reminder in the session file, and the mod removes it once that session runs through the daemon. Expanding mentions on A would restore parity.
- **One connection per run.** Each turn opens a new WebSocket. Through a TLS reverse proxy to a distant B that adds about two round trips for TLS and the upgrade.
- **Transfer that remains.** A fork returns the whole new file, and a bridge rebuild or prefix-write uploads the whole file it wrote. For a prefix-write B already holds the kept part (the parent's lines up to the cut, with a new `sessionId`), so A could send only the cut point and the imported lines; that takes new request fields. Jumping back to an older branch does not reuse that branch's session; the bridge remembers only the latest one per pi session.
- **Session files over about 512 MiB** do not work remotely: B reads a session file as one string, and Node's strings stop there.
- **B keeps transcripts.** B retains private files in the single-login or pooled cache described above for up to `--keep-days` after last use, subject to the sweep interval. Changing the client copy does not erase those files.
- **B's settings are not used.** Claude Code on B needs everything beyond the OAuth login in the daemon's environment; an `apiKeyHelper` in B's `settings.json` has no effect.
- **Worker diagnostics.** A still receives the Claude Code version, model, timings, status information and Claude Code's error text. Worker stderr and the daemon's own reasons for a failed start are in B's log.
- **Not yet done:**
  - AskClaude is not wired.
  - A dropped connection ends the query, and the bridge reports a failed turn. Its next turn replaces the old run on B within about 5 seconds when that run's connection no longer answers (see "A run that went quiet"); when B's copy has moved on, A sends its own.
  - Only a Linux B has been tested, never a separate physical machine.

## How to run

On B, use Node ≥ 20 and Claude Code 2.1.346 in an installation that allows the bundled mod. With `claude auth login` done, run from the checkout:

```sh
npm install --omit=dev --workspace remote    # the daemon's one dependency, ws
umask 077; head -c 32 /dev/urandom | base64 > ~/.config/claude-remote-token
./remote/daemon.mjs --token-file ~/.config/claude-remote-token --claude "$(command -v claude)" \
  --agent-sdk-version 0.3.321   # the Agent SDK version the bridge pins
```

The daemon listens on `ws://127.0.0.1:7878` unless `--listen` gives another address. On A, pi runs the bridge from this repository (a checkout after `npm install`, or `pi install git:github.com/yushijinhun/pi-claude-bridge@customized`, which clones that branch and runs `npm install`); that install links the package through the npm workspace. Put the same token in `~/.config/claude-remote-token`, forward the port and add the remote to `~/.pi/agent/claude-bridge.json`:

```sh
ssh -N -L 7878:127.0.0.1:7878 B &
```

When other users share A or B, use Unix sockets at both ends instead: give the daemon `--listen unix:$HOME/.claude-remote/daemon.sock`, run `mkdir -m 700 -p ~/.claude-remote` on A, forward with `ssh -N -o StreamLocalBindUnlink=yes -L ~/.claude-remote/b.sock:/home/you/.claude-remote/daemon.sock B &`, and use `ws+unix:///home/you/.claude-remote/b.sock` as the URL (see "Unix sockets" under "The connection").

```json
{ "provider": { "remote": { "url": "ws://127.0.0.1:7878", "tokenFile": "~/.config/claude-remote-token" } } }
```

Without a tunnel, put a TLS reverse proxy on B in front of the daemon and use its `wss://` URL. It must pass the `Upgrade`, `Connection` and `Authorization` headers and keep idle connections open for more than 20 seconds (nginx: `proxy_http_version 1.1`, `proxy_set_header Upgrade $http_upgrade`, `proxy_set_header Connection "upgrade"`, a long `proxy_read_timeout`). A checks the proxy's certificate as any Node TLS client does; for a private CA, start pi with `NODE_EXTRA_CA_CERTS`. On a network you trust, the daemon can also listen on one of B's addresses (`--listen 0.0.0.0:7878`), with `ws://B:7878` as the URL (see "Reaching B" under "The connection").

Daemon options take `--name value` or `--name=value`, and an unknown option stops the daemon; `--listen` takes `host:port`, an IPv6 host in brackets (`[::1]:7878`), or `unix:` and a socket's absolute path. Other daemon options: `--max-runs` (default 8), `--keepalive-seconds` (default 20, at most 30), `--path` (default `/`), `--keep-days` (default 30), and `--spawn-cwd` and `--tmp-dir` for the empty working directory and Claude Code's temporary directory (defaults under `/tmp/claude-remote-<uid>/`; created again before each run, and refused if another user could change them). One daemon at a time may use a spawn directory. The token can also come from `CLAUDE_REMOTE_TOKEN`. On A, `CLAUDE_BRIDGE_REMOTE` and `CLAUDE_BRIDGE_REMOTE_TOKEN` set the URL and token from the environment.

To run the tests, install the checkout's dependencies (`npm install` at the root; `remote/` is a workspace) and give the simulated B its own config dir. For the mock API an empty one and a dummy key are enough:

```sh
mkdir -m 700 /tmp/claude-b
export B_CLAUDE_CONFIG_DIR=/tmp/claude-b ANTHROPIC_API_KEY=sk-ant-dummy
```

The tests on the real API (`REAL=1`, the integration tests) need your login there, without the dummy key. Copy the login without the refresh token, as the SDK does for its own temporary config dirs, so the copy can never rotate your real token. The access token lasts a few hours:

```sh
unset ANTHROPIC_API_KEY
python3 -c 'import json,os; h=os.path.expanduser("~"); c=json.load(open(h+"/.claude/.credentials.json")); c["claudeAiOauth"].pop("refreshToken",None); g=json.load(open(h+"/.claude.json")); open("/tmp/claude-b/.credentials.json","w").write(json.dumps(c)); open("/tmp/claude-b/.claude.json","w").write(json.dumps({k:g[k] for k in ("oauthAccount","userID") if k in g}))'
```

Then:

- `node remote/test/e2e-mock.mjs`: no usage. It needs `bwrap`, and uses `nginx` and `openssl` if installed.
- `npm run test:remote-pool`: isolated dummy accounts and a mock API.
- `remote/test/pi-e2e.sh`, or with `REAL=1`. pi runs with its own agent directory in the test's work dir unless `PI_CODING_AGENT_DIR` is set.
- `remote/test/run-int-remote.sh tests/int-tool-message.mjs` (`BRIDGE_DIR` selects another checkout with dependencies).

`B_CLAUDE_CONFIG_DIR` must not live under the checkout's parent directory, which is hidden on B.

## Next steps

1. Let a prefix-write send only the cut point and the imported lines.
2. Report a dropped connection to the bridge so it can retry instead of failing the query.
3. Expand `@path` on A.
4. Wire AskClaude through the same spawner.
5. Run `e2e-mock.mjs` in CI against the pinned Claude Code, and on every pin bump.
