// Real Claude Code + Agent SDK + unchanged remote client against a local API.
// No subscription traffic or credentials are used. Run: node --test remote/test/e2e-pool.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { createSession, getSessionPath } from "cc-session-io";
import { createRemoteSpawner } from "../spawner.mjs";
import { AccountPool } from "../accounts.mjs";
import { RESUME_MARKER } from "../protocol.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const binary = process.env.CLAUDE_BIN ?? join(dirname(require.resolve("@anthropic-ai/claude-agent-sdk")), "..", "claude-agent-sdk-linux-x64", "claude");
const model = "claude-haiku-4-5";
const parse = (file) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const resultText = (body) => body.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((b) => b.type === "tool_result");
const toolNames = (call) => (call.body.tools ?? []).map((t) => t.name).sort();
// Claude Code up to 2.1.321 turns down a model request that a mod edited, as it
// runs with nonessential traffic off. The daemon's mod then sends the request
// as Claude Code wrote it: with the identity line in front of the system
// prompt, and with the resume marker after an account switch. 2.1.346 sends
// the edited request.
const EDITS_REQUESTS = /^\S+/.exec(execFileSync(binary, ["--version"], { encoding: "utf8" }))[0].localeCompare("2.1.321", undefined, { numeric: true }) > 0;
const IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
/** A request's system prompt, after the billing header Claude Code puts first. */
const systemPrompt = (call) => call.body.system.map((b) => b.text).filter((t) => !t.startsWith("x-anthropic-billing-header:"));
/** What that is for a client that sent `prompt`. */
const promptAlone = (prompt) => [...(EDITS_REQUESTS ? [] : [IDENTITY]), ...(prompt ? [prompt] : [])];
// What Claude Code tells the model on its own: the machine and the login, the
// date, the model's name, how it resumed a turn, how it delivers a message
// sent mid-turn.
const CLAUDE_CODE_TEXT = /# Environment|# userEmail|@example\.com|was re-read|Today's date|You are powered by the model|Continue from where you left off|This is how Claude Code surfaces/;

async function success(res, body, blocks = [{ type: "text", text: "OK" }], { partial = false, headers = {}, afterDelta } = {}) {
	if (!body.stream) {
		res.writeHead(200, { "content-type": "application/json", ...headers });
		return res.end(JSON.stringify({ id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", content: blocks, model: body.model, stop_reason: blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 3 } }));
	}
	const send = (m) => res.write(`event: ${m.type}\ndata: ${JSON.stringify(m)}\n\n`);
	res.writeHead(200, { "content-type": "text/event-stream", ...headers });
	send({ type: "message_start", message: { id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
	for (const [index, b] of blocks.entries()) {
		send({ type: "content_block_start", index, content_block: b.type === "tool_use" ? { ...b, input: {} } : b.type === "thinking" ? { type: "thinking", thinking: "", signature: "" } : { type: "text", text: "" } });
		if (b.type === "thinking") {
			send({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } });
			send({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: b.signature } });
		} else send({ type: "content_block_delta", index, delta: b.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(b.input) } : { type: "text_delta", text: b.text } });
		if (afterDelta) await afterDelta(b);
		send({ type: "content_block_stop", index });
	}
	if (partial) send({ type: "error", error: { type: "rate_limit_error", message: "usage limit" } });
	else {
		send({ type: "message_delta", delta: { stop_reason: blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
		send({ type: "message_stop" });
	}
	res.end();
}
function quota(res, seconds = 60, type = "five_hour") {
	res.writeHead(429, { "content-type": "application/json", "retry-after": "0", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + seconds), "anthropic-ratelimit-unified-representative-claim": type });
	res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Your usage limit has been reached" } }));
}
function expired(res) {
	res.writeHead(401, { "content-type": "application/json" });
	res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "OAuth access token has expired. Re-authenticate to continue." } }));
}
// Claude Code answers a 401 by asking its sign-in service for a new token.
// With this in the daemon's environment that request fails on this machine,
// as it does for a login that can no longer be renewed.
const NO_RENEWAL = { HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost" };
const signIn = (configDir, token) => writeFileSync(join(configDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `sk-ant-oat01-${token}`, refreshToken: "dummy", expiresAt: Date.now() + 86400_000, scopes: ["user:inference", "user:profile"], subscriptionType: "max", rateLimitTier: "default_claude_max_20x" } }), { mode: 0o600 });

/** `env` is added to the daemon's environment; `ids` name the two accounts
 *  (the API sees each as the last hyphen-separated part of its token). */
async function fixture(reply, config = {}, { env = {}, ids = ["first", "second"] } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "remote-pool-test-"));
	const accounts = ids.map((id) => {
		const configDir = join(dir, id); mkdirSync(configDir, { mode: 0o700 });
		signIn(configDir, id);
		// Two logins of one person in one organization, as Claude Code reads them.
		writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: crypto.randomUUID(), emailAddress: `${id}@example.com`, organizationUuid: "00000000-0000-4000-8000-000000000001", organizationRole: "user", billingType: "stripe_subscription" } }), { mode: 0o600 });
		return { id, configDir };
	});
	const accountsFile = join(dir, "accounts.json");
	writeFileSync(accountsFile, JSON.stringify({ accounts, ...config }));
	const calls = [], daemons = [], children = [], apiErrors = [], pools = [];
	const started = new EventEmitter();
	const api = createServer(async (req, res) => {
		try {
			let raw = ""; for await (const c of req) raw += c;
			if (!/^\/v1\/messages(\?|$)/.test(req.url)) return res.writeHead(404).end();
			const body = JSON.parse(raw), account = String(req.headers.authorization).split("-").at(-1);
			const call = { body, account }; calls.push(call);
			await reply({ res, body, account, calls, call });
		} catch (error) { apiErrors.push(error); res.destroy(); }
	});
	await new Promise((r) => api.listen(0, "127.0.0.1", r));
	const apiUrl = `http://127.0.0.1:${api.address().port}`;
	let log = "";
	async function daemon(extra = [], daemonEnv = {}) {
		const index = daemons.length;
		const socket = join(dir, `daemon-${index}.sock`);
		const proc = spawn(process.execPath, [resolve(here, "../daemon.mjs"), "--listen", `unix:${socket}`, "--claude", binary, "--spawn-cwd", join(dir, `cwd-${index}`), "--tmp-dir", join(dir, `tmp-${index}`), "--accounts-file", accountsFile, ...extra], {
			stdio: ["ignore", "ignore", "pipe"],
			env: { ...process.env, CLAUDE_REMOTE_TOKEN: "test", CLAUDE_CONFIG_DIR: join(dir, "daemon-config"), ANTHROPIC_BASE_URL: apiUrl, _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1", ANTHROPIC_API_KEY: "must-be-removed", CLAUDE_CODE_OAUTH_TOKEN: "must-be-removed", ...env, ...daemonEnv },
		});
		daemons.push(proc);
		console.log(`Waiting for daemon PID ${proc.pid} to listen`);
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error(`daemon startup timeout: ${log}`)); }, 15000);
			proc.stderr.on("data", (d) => { log += d; appendFileSync(join(dir, "daemon.log"), d); if (process.env.E2E_VERBOSE) process.stderr.write(d); if (String(d).includes("listening on")) { clearTimeout(timer); resolve(); } });
			proc.on("exit", (code) => { clearTimeout(timer); reject(new Error(`daemon exited ${code}: ${log}`)); });
		});
		return createRemoteSpawner({ url: `ws+unix://${socket}`, token: "test", claudeDir: join(dir, "client-config") });
	}
	const spawner = await daemon();
	let toolCalls = 0, onEffect = async () => {};
	const server = () => createSdkMcpServer({ name: "custom-tools", tools: [tool("effect", "Perform an effect", {}, async () => { toolCalls++; await onEffect(); return { content: [{ type: "text", text: "EFFECT DONE" }] }; })] });
	const frames = [];
	async function run(prompt, extra = {}, via = spawner) {
		const messages = [];
		const q = query({ prompt, options: {
			cwd: dir, model, tools: [], permissionMode: "bypassPermissions", strictMcpConfig: true, settingSources: ["user"], includePartialMessages: true,
			settings: { autoMemoryEnabled: false, claudeMdExcludes: ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"], includeGitInstructions: false, outputStyle: "default" },
			mcpServers: { "custom-tools": server() }, extraArgs: { "replay-user-messages": null },
			spawnClaudeCodeProcess: (options) => {
				const child = via(options); children.push(child);
				child.spawnCount = 0; child.on("spawn", () => { child.spawnCount++; started.emit("spawn", child); });
				child.stderrText = ""; child.stderr.on("data", (d) => { child.stderrText += d; });
				let buffered = "";
				child.stdout.on("data", (d) => { buffered += d; let end; while ((end = buffered.indexOf("\n")) >= 0) { const s = buffered.slice(0, end); buffered = buffered.slice(end + 1); if (s.trim()) { const frame = JSON.parse(s); frames.push(frame); started.emit("frame", frame); } } });
				return child;
			}, ...extra,
		} });
		const timer = setTimeout(() => q.close(), 15000);
		try { for await (const m of q) messages.push(m); if (apiErrors.length) throw apiErrors[0]; }
		catch (error) { error = apiErrors[0] ?? error; error.message += `\nDaemon log:\n${log}\nLast frames:\n${JSON.stringify(frames.slice(-5))}`; throw error; }
		finally { clearTimeout(timer); }
		return { messages, result: messages.findLast((m) => m.type === "result"), session: messages.find((m) => m.type === "system" && m.subtype === "init")?.session_id };
	}
	function nextFrame(predicate) {
		const found = frames.find(predicate);
		if (found) return Promise.resolve(found);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => { started.off("frame", receive); reject(new Error("client did not receive the expected frame within five seconds")); }, 5000);
			function receive(frame) { if (predicate(frame)) { clearTimeout(timer); started.off("frame", receive); resolve(frame); } }
			started.on("frame", receive);
		});
	}
	function pool() {
		const p = new AccountPool(accountsFile, (path) => { mkdirSync(path, { recursive: true }); return path; });
		pools.push(p);
		return p;
	}
	return { dir, accounts, accountsFile, apiUrl, calls, frames, children, daemon, run, nextFrame, pool, nextSpawn: () => once(started, "spawn"), set onEffect(fn) { onEffect = fn; }, get toolCalls() { return toolCalls; }, get log() { return log; },
		file: (id) => getSessionPath(id, dir, join(dir, "client-config")),
		async close() {
			for (const p of pools) p.close();
			for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			for (const proc of daemons) if (proc.exitCode === null && proc.signalCode === null) {
				console.log(`Waiting for daemon PID ${proc.pid} to exit after SIGTERM`);
				const exited = once(proc, "exit"); proc.kill("SIGTERM"); await exited;
			}
			api.closeAllConnections(); await new Promise((r) => api.close(r));
			if (!process.env.E2E_KEEP) rmSync(dir, { recursive: true, force: true });
		},
	};
}
function transparent(f, run) {
	assert.equal(run.result?.is_error, false, JSON.stringify(run.result) ?? "no result");
	assert.equal(run.messages.filter((m) => m.type === "result").length, 1);
	assert.equal(run.messages.filter((m) => m.type === "system" && m.subtype === "init").length, 1);
	assert.equal(f.children.at(-1).spawnCount, 1);
	assert.ok(!JSON.stringify(f.frames).includes("<synthetic>"));
	assert.ok(!f.frames.some((m) => m.type === "rate_limit_event" || m.subtype === "ui_log"));
	assert.ok(!f.frames.some((m) => m.resume_reason));
	const records = parse(f.file(run.session));
	const uuids = new Set(records.flatMap((r) => [r.uuid, r.attachment?.source_uuid]).filter(Boolean));
	for (const m of run.messages) if (["assistant", "user"].includes(m.type)) assert.ok(uuids.has(m.uuid), `missing forwarded UUID ${m.uuid}`);
	assert.ok(!records.some((r) => r.message?.model === "<synthetic>"));
	assert.ok(records.filter((r) => r.cwd).every((r) => r.cwd === f.dir));
	assert.ok(!records.some((r) => r.gitBranch || r.type === "session-owner" || r.type.startsWith("api-request") || ["session_context", "credential_org", "environment"].includes(r.attachment?.type)));
	const wire = JSON.stringify([records, f.frames]);
	for (const a of f.accounts) {
		assert.ok(!wire.includes(a.configDir), "account directory reached the client");
		assert.ok(!wire.includes(`${a.id}@example.com`), "account email reached the client");
		const { accountUuid, organizationUuid } = JSON.parse(readFileSync(join(a.configDir, ".claude.json"), "utf8")).oauthAccount;
		assert.ok(!wire.includes(accountUuid) && !wire.includes(organizationUuid), "account or organization id reached the client");
	}
	for (const m of f.frames) {
		if (m.type === "system" && m.subtype === "init") {
			assert.equal(m.cwd, f.dir);
			assert.deepEqual(m.plugins, []);
			for (const field of ["original_cwd", "messaging_socket_path", "additional_directories"]) assert.ok(!(field in m));
		}
		const reply = m.response?.response;
		if (reply?.account) assert.deepEqual(reply.account, {});
	}
	for (const call of f.calls) {
		assert.deepEqual(toolNames(call), toolNames(f.calls[0]), `request ${f.calls.indexOf(call)} on ${call.account}`);
		assert.ok(toolNames(call).every((name) => name.startsWith("mcp__custom-tools__")), `a tool of Claude Code's own: ${toolNames(call)}`);
		assert.doesNotMatch(JSON.stringify(call.body.messages), CLAUDE_CODE_TEXT);
		assert.doesNotMatch(systemPrompt(call).join("\n"), /You are Claude Code/);
		if (EDITS_REQUESTS) assert.ok(!JSON.stringify(call.body).includes(RESUME_MARKER) && !systemPrompt(call).includes(IDENTITY), `request ${f.calls.indexOf(call)} on ${call.account}`);
	}
}

test("a session written without the mod loses private rows on resume, including after a cache miss", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body }) => success(res, body));
	try {
		// Get actual pre-mod rows from Claude Code. No server rewrite has
		// happened yet, so this also exercises a local-to-remote switch.
		const configDir = f.accounts[0].configDir;
		const old = await f.run("PRE-MOD QUESTION about reader@example.net", {
			spawnClaudeCodeProcess: undefined, pathToClaudeCodeExecutable: binary, systemPrompt: "Before the mod",
			env: { PATH: process.env.PATH, HOME: f.dir, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: f.apiUrl, _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...NO_RENEWAL },
		});
		const first = f.calls.shift();
		assert.match(JSON.stringify(first.body.messages), /first@example\.com/);
		assert.match(JSON.stringify(first.body.messages), /# Environment/);
		assert.match(JSON.stringify(first.body.messages), /Today's date/);
		assert.match(JSON.stringify(first.body.messages), /You are powered by the model/);
		const file = f.file(old.session);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, readFileSync(getSessionPath(old.session, f.dir, configDir)));
		const { accountUuid, organizationUuid } = JSON.parse(readFileSync(join(configDir, ".claude.json"), "utf8")).oauthAccount;
		assert.ok(readFileSync(file, "utf8").includes(accountUuid));

		const cwd = join(f.dir, "cwd-0");
		execFileSync("git", ["init", "-q", "-b", "private-worker-branch"], { cwd });
		execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=test@example.com", "commit", "-qm", "fixture", "--allow-empty"], { cwd });
		const resumed = await f.run("REMOTE QUESTION", { resume: old.session, systemPrompt: "Updated instructions" });
		// Claude Code recorded the prompt the session began with; this run's replaces it.
		assert.deepEqual(systemPrompt(f.calls.at(-1)), promptAlone("Updated instructions"));
		transparent(f, resumed);
		assert.equal(resumed.session, old.session);
		const wire = JSON.stringify([parse(file), f.frames]);
		for (const marker of [accountUuid, organizationUuid, "private-worker-branch", cwd, "first@example.com"]) assert.ok(!wire.includes(marker), marker);
		const rows = parse(file);
		const ids = new Set(rows.map((r) => r.uuid));
		assert.ok(rows.every((r) => !r.parentUuid || ids.has(r.parentUuid)));
		assert.ok(!rows.some((r) => r.attachment?.type === "attachment_answer" && ["environment", "session_context"].includes(r.attachment.row?.type)));
		const cold = await f.run("AFTER CACHE MISS", { resume: old.session }, await f.daemon());
		transparent(f, cold);
		assert.equal(cold.session, old.session);
		for (const question of ["PRE-MOD QUESTION about reader@example.net", "REMOTE QUESTION", "AFTER CACHE MISS"]) assert.ok(JSON.stringify(f.calls.at(-1).body.messages).includes(question));
	} finally { await f.close(); }
});

test("pi's prompt is the whole system prompt on fresh turns, resume and account switches, from older clients too", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body, calls }) => calls.length === 2 ? quota(res) : success(res, body));
	try {
		const pi = "Use pi's tools and follow the project rules.";
		const first = await f.run("REMEMBER THE FIRST TURN", { systemPrompt: pi });
		transparent(f, first);
		// Older bridges sent pi's prompt as the append to Claude Code's preset.
		const resumed = await f.run("SECOND TURN", { systemPrompt: { type: "preset", preset: "claude_code", append: pi }, resume: first.session });
		transparent(f, resumed);
		assert.equal(resumed.session, first.session);
		assert.deepEqual(f.calls.map((c) => c.account), ["first", "first", "second"]);
		for (const call of f.calls) {
			assert.ok(JSON.stringify(call.body.messages).includes("REMEMBER THE FIRST TURN"));
			assert.deepEqual(systemPrompt(call), promptAlone(pi));
		}
		// Without a prompt of the client's there is none: the preset alone, as an
		// older bridge sent it for an empty pi prompt, and no prompt at all.
		for (const systemPrompt of [{ type: "preset", preset: "claude_code" }, undefined]) transparent(f, await f.run("NO PROMPT", { systemPrompt, resume: first.session }));
		for (const call of f.calls.slice(-2)) assert.deepEqual(systemPrompt(call), promptAlone());
	} finally { await f.close(); }
});

test("B's date stays out of the model's input, also when it changes between turns", { timeout: 30000 }, async () => {
	// UTC-12 and UTC+14 are 26 hours apart, so the second daemon is always on a later date.
	const f = await fixture(({ res, body }) => success(res, body), {}, { env: { TZ: "Etc/GMT+12" } });
	try {
		const first = await f.run("BEFORE MIDNIGHT");
		transparent(f, first);
		const resumed = await f.run("AFTER MIDNIGHT", { resume: first.session }, await f.daemon([], { TZ: "Etc/GMT-14" }));
		transparent(f, resumed);
		assert.equal(f.calls.length, 2);
		// Claude Code did note the change, and its notice is what the mod kept back.
		assert.ok(parse(f.file(first.session)).some((r) => r.attachment?.type === "date" && r.attachment.changed));
	} finally { await f.close(); }
});

test("the daemon's log names what the mod removed, each thing once", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body }) => success(res, body));
	try {
		const first = await f.run("ONE", { systemPrompt: "pi" });
		await f.run("TWO", { systemPrompt: "pi", resume: first.session });
		await f.run("ANOTHER SESSION", { systemPrompt: "pi" });
		const said = f.log.split("\n").filter((line) => line.includes("Claude Code plugin pi-remote-context: ")).map((line) => line.replace(/^.*pi-remote-context: /, ""));
		assert.equal(new Set(said).size, said.length, said.join("\n"));
		for (const removed of ["context userEmail", "context currentDate", "attachment environment", "attachment date", "attachment model"]) assert.ok(said.includes(`removed ${removed}`), said.join("\n"));
		const requests = said.filter((line) => /a system prompt|a request|a model request/.test(line));
		if (EDITS_REQUESTS) assert.deepEqual(requests, ["removed the identity line from a system prompt"]);
		else assert.ok(requests.length === 1 && /^left a model request as it was: .*credential is withheld/.test(requests[0]), requests.join("\n"));
	} finally { await f.close(); }
});

test("a request that failed on its way is sent again by Claude Code, edited as the first", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body, calls }) => calls.length === 1 ? res.destroy() : success(res, body));
	try {
		transparent(f, await f.run("DROPPED ONCE", { systemPrompt: "pi" }));
		assert.equal(f.calls.length, 2);
		for (const call of f.calls) assert.deepEqual(systemPrompt(call), promptAlone("pi"));
		assert.deepEqual(f.calls[1].body.messages, f.calls[0].body.messages);
	} finally { await f.close(); }
});

test("quota before inference: one logical process, sticky resume, shared limits across daemons", { timeout: 60000 }, async () => {
	const f = await fixture(({ res, body, account }) => account === "first" ? quota(res) : success(res, body), { scheduling: "sticky" });
	try {
		const first = await f.run("FIRST REQUEST"); transparent(f, first);
		const original = parse(f.file(first.session));
		const cut = original.findLast((r) => r.type === "assistant").uuid;
		assert.deepEqual(f.calls.map((c) => c.account), ["first", "second"]);
		const second = await f.run("RESUMED REQUEST", { resume: first.session }); transparent(f, second);
		assert.equal(second.session, first.session);
		const otherDaemon = await f.daemon();
		const third = await f.run("OTHER DAEMON", {}, otherDaemon); transparent(f, third);
		assert.deepEqual(f.calls.map((c) => c.account), ["first", "second", "second", "second"]);
		const ancestor = readFileSync(f.file(first.session), "utf8");
		const fork = await f.run("FORK REQUEST", { resume: first.session, forkSession: true, resumeSessionAt: cut, sessionId: crypto.randomUUID() }); transparent(f, fork);
		assert.notEqual(fork.session, first.session);
		assert.equal(readFileSync(f.file(first.session), "utf8"), ancestor);
		assert.ok(parse(f.file(fork.session)).some((r) => r.uuid === cut));
		const [local, remote] = await Promise.all([f.run("CONCURRENT LOCAL CLIENT"), f.run("CONCURRENT REMOTE CLIENT", {}, otherDaemon)]);
		transparent(f, local); transparent(f, remote);
		assert.notEqual(local.session, remote.session);
		assert.ok(!readFileSync(f.file(local.session), "utf8").includes("CONCURRENT REMOTE CLIENT"));
		assert.ok(!readFileSync(f.file(remote.session), "utf8").includes("CONCURRENT LOCAL CLIENT"));
	} finally { await f.close(); }
});

test("quota after a signed thinking/tool response resumes without repeating the tool", { timeout: 60000 }, async () => {
	const f = await fixture(({ res, body, account }) => {
		if (!resultText(body).length) success(res, body, [{ type: "thinking", thinking: "Plan an effect", signature: "opaque-signature-to-preserve" }, { type: "tool_use", id: "toolu_effect", name: "mcp__custom-tools__effect", input: {} }]);
		else if (account === "first") quota(res);
		else success(res, body);
	});
	try {
		const pi = "Run effects only through pi.";
		const run = await f.run("DO ONE EFFECT", { systemPrompt: pi }); transparent(f, run);
		assert.equal(f.toolCalls, 1);
		assert.deepEqual(f.calls.map((c) => c.account), ["first", "first", "second"]);
		for (const call of f.calls) assert.deepEqual(systemPrompt(call), promptAlone(pi));
		assert.equal(run.messages.filter((m) => m.type === "assistant").flatMap((m) => m.message.content).filter((b) => b.type === "tool_use").length, 1);
		const recovered = f.calls.at(-1).body;
		assert.ok(JSON.stringify(recovered.messages).includes("EFFECT DONE"));
		assert.ok(!JSON.stringify(recovered.messages).includes("No response requested."));
		assert.ok(JSON.stringify(recovered.messages).includes("opaque-signature-to-preserve"));
		assert.ok(toolNames(f.calls.at(-1)).includes("mcp__custom-tools__effect"));
		// Claude Code resumes the turn with the daemon's marker in a message of its
		// own. Without it the second login gets the request the first one refused.
		if (EDITS_REQUESTS) assert.deepEqual(recovered.messages, f.calls[1].body.messages);
		else assert.equal(JSON.stringify(recovered.messages).split(RESUME_MARKER).length, 2);
		// The marker is in the session file from then on, and out of every request.
		assert.equal(readFileSync(f.file(run.session), "utf8").split(RESUME_MARKER).length, 2);
		transparent(f, await f.run("NEXT TURN", { systemPrompt: pi, resume: run.session }));
		assert.equal(JSON.stringify(f.calls.at(-1).body.messages).split(RESUME_MARKER).length, EDITS_REQUESTS ? 1 : 2);
	} finally { await f.close(); }
});

// After a tool result the bridge writes the turn's prompt into the session
// file, for Claude Code to resume instead of reading it from stdin (#274).
function inlinePromptRun(f, text, via) {
	const session = createSession({ projectPath: f.dir, claudeDir: join(f.dir, "client-config"), model });
	session.addUserMessage("EARLIER QUESTION");
	session.addAssistantMessage([{ type: "tool_use", id: "toolu_earlier", name: "mcp__custom-tools__effect", input: {} }]);
	session.addToolResultBlocks([{ type: "tool_result", tool_use_id: "toolu_earlier", content: "EARLIER EFFECT" }]);
	const uuid = session.addUserMessage(text);
	session.save();
	async function* nothingOnStdin() {
		while (!f.frames.some((m) => m.type === "result")) await new Promise((resolve) => setTimeout(resolve, 50));
	}
	const run = f.run(nothingOnStdin(), {
		resume: session.sessionId,
		env: { ...process.env, CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1", CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "0" },
		extraArgs: { "replay-user-messages": null, "await-initialize": null },
	}, via);
	return { uuid, run, replays: () => f.frames.filter((m) => m.type === "user" && m.isReplay && m.uuid === uuid).length };
}

test("a prompt in the session file is resumed once more by the replacement worker after a quota switch", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body, account }) => account === "first" ? quota(res) : success(res, body));
	try {
		const inline = inlinePromptRun(f, "INLINE POOL PROMPT");
		const run = await inline.run; transparent(f, run);
		assert.deepEqual(f.calls.map((c) => c.account), ["first", "second"]);
		assert.ok(toolNames(f.calls[0]).includes("mcp__custom-tools__effect"));
		// The first worker took the prompt; Claude Code then resumes it on the
		// replacement as an interrupted turn, as the pool does for a prompt sent
		// on stdin.
		const sent = f.calls.map((c) => JSON.stringify(c.body.messages));
		for (const s of sent) assert.equal(s.split("INLINE POOL PROMPT").length, 2, s);
		assert.ok(sent.every((s) => !s.includes("No response requested.")));
		assert.deepEqual(sent.map((s) => s.split(RESUME_MARKER).length - 1), [0, EDITS_REQUESTS ? 0 : 1]);
		if (EDITS_REQUESTS) assert.deepEqual(f.calls[1].body.messages, f.calls[0].body.messages);
		assert.equal(inline.replays(), 1);
		const records = parse(f.file(run.session));
		assert.equal(records.filter((r) => r.uuid === inline.uuid).length, 1);
		assert.equal(records.filter((r) => r.type === "user" && JSON.stringify(r.message.content).includes("INLINE POOL PROMPT")).length, 1, JSON.stringify(records.map((r) => [r.type, r.uuid, JSON.stringify(r.message?.content ?? r.attachment?.type ?? "").slice(0, 60)])));
	} finally { await f.close(); }
});

// In safe mode Claude Code loads the mod's plugin and runs none of its hooks,
// as it does under an organization's guard. `when` is a shell test that picks
// the launches to start that way.
function daemonWithoutMod(f, when) {
	const wrapper = join(f.dir, "claude");
	// Not the daemon's own `--version` call at its start.
	writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" != --version ] && ${when}; then set -- "$@" --safe-mode; fi\nexec '${binary}' "$@"\n`, { mode: 0o700 });
	return f.daemon(["--claude", wrapper]);
}
const workers = (f, id) => (f.log.match(new RegExp(`worker pid=\\S+ account=${id} `, "g")) ?? []).length;
const passedOver = (f, id) => (f.log.match(new RegExp(`account ${id}: Claude Code does not run the remote context mod`, "g")) ?? []).length;

test("an account whose Claude Code runs without the mod is passed over", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body }) => success(res, body));
	try {
		const via = await daemonWithoutMod(f, '[ "${CLAUDE_CONFIG_DIR##*/}" = first ]');
		const run = await f.run("FIRST HAS NO MOD", {}, via);
		transparent(f, run);
		// The first worker stays two seconds for Claude Code to fetch its settings; then comes one more try.
		assert.deepEqual([workers(f, "first"), passedOver(f, "first")], [2, 1]);
		transparent(f, await f.run("AGAIN", { resume: run.session }, via));
		assert.deepEqual(f.calls.map((c) => c.account), ["second", "second"]);
		assert.deepEqual([workers(f, "first"), passedOver(f, "first")], [2, 1]);
	} finally { await f.close(); }
});

test("an account switch leaves out a worker without the mod before it resumes the interrupted turn", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body, account }) => account === "first" ? quota(res) : success(res, body));
	try {
		const via = await daemonWithoutMod(f, '[ "${CLAUDE_CONFIG_DIR##*/}" = second ]');
		// With the second login passed over, the first one's quota is what the run waits for.
		await assert.rejects(f.run("INTERRUPTED", {}, via), /Claude quota exceeded: rate limit/);
		assert.match(f.log, /account=second .*recovery=true/);
		assert.deepEqual(f.calls.map((c) => c.account), ["first"]);
		assert.deepEqual([workers(f, "second"), passedOver(f, "second")], [2, 1]);
	} finally { await f.close(); }
});

test("a worker that starts without the mod once is tried again on the same account", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body }) => success(res, body));
	try {
		// Only the first launch: as with settings cached before the organization allowed the mod.
		const marker = join(f.dir, "started");
		const via = await daemonWithoutMod(f, `[ ! -e '${marker}' ] && : > '${marker}'`);
		// The prompt is in the session file, and a worker that resumes it sends its
		// request unasked: on a login that has not run the mod yet, workers that
		// only initialize go first.
		const inline = inlinePromptRun(f, "INLINE PROMPT AFTER SETTLING", via);
		transparent(f, await inline.run);
		assert.deepEqual(f.calls.map((c) => c.account), ["first"]);
		const sent = JSON.stringify(f.calls[0].body.messages);
		assert.equal(sent.split("INLINE PROMPT AFTER SETTLING").length, 2);
		assert.ok(!sent.includes("No response requested."));
		assert.equal(inline.replays(), 1);
		assert.deepEqual([workers(f, "first"), workers(f, "second"), passedOver(f, "first")], [3, 0, 0]);
	} finally { await f.close(); }
});

test("with no login that runs the mod the run fails before any request", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body }) => success(res, body));
	try {
		const via = await daemonWithoutMod(f, "true");
		await assert.rejects(f.run("NO MOD ANYWHERE", {}, via), /Claude Code did not start the remote context mod/);
		assert.deepEqual([f.calls.length, passedOver(f, "first"), passedOver(f, "second")], [0, 1, 1]);
		// While both are passed over, a run starts no Claude Code.
		const started = (f.log.match(/worker pid=/g) ?? []).length;
		await assert.rejects(f.run("STILL NO MOD", {}, via), /Claude Code did not start the remote context mod/);
		assert.equal((f.log.match(/worker pid=/g) ?? []).length, started);
	} finally { await f.close(); }
});

test("a prompt in the session file waits, as one on stdin does, until an account has quota", { timeout: 30000 }, async () => {
	const f = await fixture(({ res, body, call }) => { call.at = Date.now(); success(res, body); }, { exhausted: "wait" });
	try {
		writeFileSync(f.accountsFile, JSON.stringify({ accounts: [f.accounts[0]], exhausted: "wait" }));
		const pool = f.pool();
		const resetsAt = Math.floor(Date.now() / 1000) + 2;
		pool.reject(pool.accounts[0], model, { resetsAt });
		const inline = inlinePromptRun(f, "INLINE WAITING PROMPT");
		const run = await inline.run; transparent(f, run);
		assert.equal(f.calls.length, 1);
		assert.ok(f.calls[0].at >= resetsAt * 1000, `the prompt reached the API ${resetsAt * 1000 - f.calls[0].at} ms before the reset`);
		assert.equal(inline.replays(), 1);
	} finally { await f.close(); }
});

test("all accounts drained: wait inside the daemon, then continue on reset", { timeout: 60000 }, async () => {
	const rejected = new Set();
	const f = await fixture(({ res, body, account }) => {
		if (!rejected.has(account)) { rejected.add(account); quota(res, 1); }
		else success(res, body);
	}, { exhausted: "wait" });
	try {
		const run = await f.run("WAIT FOR RESET"); transparent(f, run);
		assert.equal(rejected.size, 2);
		assert.equal(f.calls.length, 3);
	} finally { await f.close(); }
});


test("text and thinking reach the client before the API finishes each block", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body }) => success(res, body, [
  { type: "thinking", thinking: "THINKING IN PROGRESS", signature: "opaque-streaming-signature" },
  { type: "text", text: "TEXT IN PROGRESS" },
 ], { afterDelta: async (block) => {
  await f.nextFrame((m) => m.type === "stream_event" && m.event.type === "content_block_delta" && (block.type === "thinking" ? m.event.delta.thinking === block.thinking : m.event.delta.text === block.text));
  assert.equal(res.writableEnded, false);
  assert.ok(!f.frames.some((m) => m.type === "stream_event" && m.event.type === "message_stop"));
 } }));
 try {
  const run = await f.run("STREAM BEFORE COMPLETION"); transparent(f, run);
  assert.equal(f.calls.length, 1);
 } finally { await f.close(); }
});

test("an interrupted text stream is replaced when switching accounts", { timeout: 30000 }, async () => {
 let partial = false;
 const f = await fixture(({ res, body, account }) => {
  if (account === "second") return success(res, body);
  if (!partial) { partial = true; return success(res, body, [{ type: "text", text: "DISCARDED PARTIAL" }], { partial: true, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 60), "anthropic-ratelimit-unified-representative-claim": "five_hour" } }); }
  quota(res);
 });
 try {
  const run = await f.run("RECOVER PARTIAL"); transparent(f, run);
  assert.ok(f.frames.some((m) => m.type === "stream_event" && m.event.delta?.text === "DISCARDED PARTIAL"));
  const firstStart = f.frames.findIndex((m) => m.type === "stream_event" && m.event.type === "message_start");
  const nextStart = f.frames.findIndex((m, i) => i > firstStart && m.type === "stream_event" && m.event.type === "message_start");
  assert.ok(nextStart > firstStart);
  assert.ok(!f.frames.slice(firstStart, nextStart).some((m) => m.type === "stream_event" && m.event.type === "message_stop"));
  assert.ok(!readFileSync(f.file(run.session), "utf8").includes("DISCARDED PARTIAL"));
  assert.equal(f.calls.at(-1).account, "second");
 } finally { await f.close(); }
});

test("a tool in an abandoned response never executes", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body, account }) => {
  if (account === "first") return success(res, body, [{ type: "tool_use", id: "toolu_discarded", name: "mcp__custom-tools__effect", input: {} }], { partial: true });
  if (!resultText(body).length) return success(res, body, [{ type: "tool_use", id: "toolu_recovered", name: "mcp__custom-tools__effect", input: {} }]);
  success(res, body);
 });
 try {
  const run = await f.run("RECOVER ABANDONED TOOL"); transparent(f, run);
  assert.equal(f.toolCalls, 1);
  assert.ok(!JSON.stringify(f.frames).includes("toolu_discarded"));
  assert.ok(!readFileSync(f.file(run.session), "utf8").includes("toolu_discarded"));
 } finally { await f.close(); }
});

test("a non-streaming fallback still delivers its tool call", { timeout: 30000 }, async () => {
 let interrupted = false;
 const f = await fixture(({ res, body }) => {
  if (!interrupted) {
   interrupted = true;
   return success(res, body, [{ type: "text", text: "STREAM BEFORE FALLBACK" }], { afterDelta: () => { res.write('event: content_block_delta\ndata: {"invalid":\n\n'); } });
  }
  if (!resultText(body).length) return success(res, body, [{ type: "tool_use", id: "toolu_fallback", name: "mcp__custom-tools__effect", input: {} }]);
  return success(res, body);
 });
 try {
  const run = await f.run("RECOVER WITHOUT STREAMING"); transparent(f, run);
  assert.equal(f.toolCalls, 1);
  assert.ok(f.calls.some((c) => !c.body.stream), JSON.stringify(f.calls.map((c) => ({ account: c.account, stream: c.body.stream }))));
  assert.ok(f.calls.every((c) => c.account === "first"));
 } finally { await f.close(); }
});

test("summary retries without persisting a session", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body, account }) => account === "first" ? quota(res) : success(res, body));
 try {
  const run = await f.run("SUMMARIZE THIS", {
   settings: { autoMemoryEnabled: false }, permissionMode: undefined, includePartialMessages: false,
   settingSources: [], skills: [], persistSession: false, systemPrompt: "You are a summarizer.",
   mcpServers: undefined, extraArgs: undefined, maxTurns: 1,
  });
  assert.equal(run.result?.is_error, false);
  assert.equal(run.messages.filter((m) => m.type === "result").length, 1);
  assert.deepEqual(f.calls.map((c) => c.account), ["first", "second"]);
  for (const call of f.calls) assert.deepEqual(systemPrompt(call), promptAlone("You are a summarizer."));
  assert.doesNotMatch(JSON.stringify(f.calls.map((c) => c.body.messages)), CLAUDE_CODE_TEXT);
  assert.doesNotMatch(JSON.stringify(f.frames), /@example\.com|user_output_styles_dir|messaging_socket_path/);
  assert.ok(!existsSync(f.file(run.session)));
  assert.ok(!JSON.stringify(f.frames).includes("<synthetic>"));
 } finally { await f.close(); }
});

test("a fresh query initializes while blocked, then uses the first available account", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body }) => success(res, body), { exhausted: "wait" });
 try {
  const pool = f.pool();
  for (const account of pool.accounts) pool.reject(account, model, { resetsAt: Math.floor(Date.now() / 1000) + 2 });
  const run = f.run("WAIT BEFORE THE FIRST REQUEST");
  run.catch(() => {});
  await f.nextFrame((m) => m.type === "control_response" && m.response.subtype === "success");
  assert.equal(f.calls.length, 0);
  // Another daemon discovers a longer window for the initialized account.
  pool.reject(pool.accounts[0], model, { resetsAt: Math.floor(Date.now() / 1000) + 60 });
  const result = await run; transparent(f, result);
  assert.deepEqual(f.calls.map((c) => c.account), ["second"]);
 } finally { await f.close(); }
});

test("initialization and cancellation work while every account is cooling down", { timeout: 30000 }, async () => {
 const f = await fixture(() => assert.fail("a blocked account reached the API"), { exhausted: "wait" });
 try {
  const pool = f.pool();
  for (const account of pool.accounts) pool.reject(account, model, { resetsAt: Date.now() / 1000 + 60 });
  const abortController = new AbortController();
  const spawned = f.nextSpawn();
  const run = f.run("CANCEL THIS WAIT", { abortController });
  run.catch(() => {});
  const [child] = await spawned;
  await f.nextFrame((m) => m.type === "control_response" && m.response.subtype === "success");
  assert.equal(f.calls.length, 0);
  const closed = once(child, "close");
  console.log(`Waiting for logical PID ${child.pid} to close after cancellation`);
  abortController.abort();
  await Promise.allSettled([run, closed]);
  assert.equal(f.calls.length, 0);
  assert.ok(child.exitCode !== null || child.signalCode !== null);
 } finally { await f.close(); }
});

test("steering absorbed at a tool boundary survives a quota switch once", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body, account }) => {
  if (!resultText(body).length) return success(res, body, [{ type: "tool_use", id: "toolu_steer", name: "mcp__custom-tools__effect", input: {} }]);
  if (account === "first") return quota(res);
  success(res, body);
 });
 let reachedTool, wroteSteer;
 const atTool = new Promise((resolve) => { reachedTool = resolve; });
 const submitted = new Promise((resolve) => { wroteSteer = resolve; });
 const steer = crypto.randomUUID();
 f.onEffect = async () => { reachedTool(); await submitted; };
 async function* prompts() {
  yield { type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: "DO EFFECT BEFORE STEERING" }, parent_tool_use_id: null };
  await atTool;
  yield { type: "user", uuid: steer, priority: "next", message: { role: "user", content: "STEER_AT_TOOL" }, parent_tool_use_id: null };
  wroteSteer();
 }
 try {
  const run = await f.run(prompts()); transparent(f, run);
  assert.equal(f.toolCalls, 1);
  assert.deepEqual(f.calls.map((c) => c.account), ["first", "first", "second"]);
  const steered = JSON.stringify(f.calls.at(-1).body.messages);
  assert.equal((steered.match(/STEER_AT_TOOL/g) ?? []).length, 1);
  // Claude Code's line in front of the message stays. The paragraph about
  // Claude Code that 2.1.346 puts after it is gone (transparent()).
  assert.ok(steered.includes("The user sent a new message while you were working:\\nSTEER_AT_TOOL"), steered);
  const records = parse(f.file(run.session));
  assert.equal(records.filter((r) => r.uuid === steer || r.attachment?.source_uuid === steer).length, 1);
 } finally { wroteSteer(); reachedTool(); await f.close(); }
});

test("a message sent mid-turn before the mod ran loses Claude Code's note about it on resume", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body, calls }) => calls.length === 1 ? success(res, body, [{ type: "tool_use", id: "toolu_steer", name: "mcp__custom-tools__effect", input: {} }]) : success(res, body));
 let reachedTool, wroteSteer;
 const atTool = new Promise((resolve) => { reachedTool = resolve; });
 const submitted = new Promise((resolve) => { wroteSteer = resolve; });
 f.onEffect = async () => { reachedTool(); await submitted; };
 async function* prompts() {
  yield { type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: "DO EFFECT BEFORE STEERING" }, parent_tool_use_id: null };
  await atTool;
  yield { type: "user", uuid: crypto.randomUUID(), priority: "next", message: { role: "user", content: "STEER_AT_TOOL" }, parent_tool_use_id: null };
  wroteSteer();
 }
 try {
  // A local Claude Code, as the bridge runs it without the daemon.
  const configDir = f.accounts[0].configDir;
  const old = await f.run(prompts(), {
   spawnClaudeCodeProcess: undefined, pathToClaudeCodeExecutable: binary,
   env: { PATH: process.env.PATH, HOME: f.dir, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: f.apiUrl, _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...NO_RENEWAL },
  });
  assert.match(JSON.stringify(f.calls.at(-1).body.messages), /STEER_AT_TOOL\\n\\nThis is how Claude Code surfaces/);
  f.calls.length = 0;
  mkdirSync(dirname(f.file(old.session)), { recursive: true });
  writeFileSync(f.file(old.session), readFileSync(getSessionPath(old.session, f.dir, configDir)));
  for (const prompt of ["THROUGH THE DAEMON", "AND AGAIN"]) {
   transparent(f, await f.run(prompt, { resume: old.session }));
   assert.match(JSON.stringify(f.calls.at(-1).body.messages), /The user sent a new message while you were working:\\nSTEER_AT_TOOL\\n<\/system-reminder>/);
  }
 } finally { wroteSteer(); reachedTool(); await f.close(); }
});

test("queued user messages survive a worker replacement", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body, account }) => account === "first" ? quota(res) : success(res, body));
 const ids = [crypto.randomUUID(), crypto.randomUUID()];
 async function* prompts() {
  yield { type: "user", uuid: ids[0], message: { role: "user", content: "FIRST QUEUED PROMPT" }, parent_tool_use_id: null };
  yield { type: "user", uuid: ids[1], priority: "next", message: { role: "user", content: "SECOND QUEUED PROMPT" }, parent_tool_use_id: null };
 }
 try {
  const run = await f.run(prompts());
  assert.equal(run.result?.is_error, false);
  const records = parse(f.file(run.session));
  for (const id of ids) assert.equal(records.filter((r) => r.uuid === id).length, 1);
  const delivered = f.calls.filter((c) => c.account === "second").map((c) => JSON.stringify(c.body.messages)).join("\n");
  assert.ok(delivered.includes("FIRST QUEUED PROMPT"));
  assert.ok(delivered.includes("SECOND QUEUED PROMPT"));
  assert.equal(f.children[0].spawnCount, 1);
 } finally { await f.close(); }
});

test("a successful response with a rejected window is delivered once", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body }) => success(res, body, undefined, { headers: {
  "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 60), "anthropic-ratelimit-unified-representative-claim": "five_hour",
 } }));
 try {
  const run = await f.run("LAST ALLOWED RESPONSE"); transparent(f, run);
  assert.equal(f.calls.length, 1);
 } finally { await f.close(); }
});

test("an API error reaches the client in Claude Code's words, without the login's address or directory, and without switching accounts", { timeout: 30000 }, async () => {
	let detail;
	const f = await fixture(({ res }) => res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: detail } })));
	try {
		const { configDir } = f.accounts[0];
		detail = `invalid model request for first@example.com in ${configDir}`;
		await assert.rejects(f.run("INVALID REQUEST"), /exited with code 1/);
		const result = f.frames.findLast((m) => m.type === "result");
		assert.equal(result?.is_error, true);
		assert.equal(result.result, "API Error: 400 invalid model request for [redacted] in [redacted]");
		const records = parse(f.file(result.session_id));
		assert.ok(records.some((r) => r.message?.model === "<synthetic>" && r.message.content[0].text === result.result));
		const told = JSON.stringify([f.frames, f.children[0].stderrText, records]);
		assert.ok(!told.includes("first@example.com") && !told.includes(configDir));
		assert.ok(f.log.includes(detail));
		assert.ok(f.calls.length > 0 && f.calls.every((c) => c.account === "first"));
		assert.equal((f.log.match(/worker pid=/g) ?? []).length, 1);
	} finally { await f.close(); }
});

test("a login the API refuses is passed over until its credentials change", { timeout: 60000 }, async () => {
	const f = await fixture(({ res, body, account }) => account === "first" ? expired(res) : success(res, body), {}, { env: NO_RENEWAL });
	try {
		const marker = join(f.accounts[0].configDir, "claude-remote", "login-refused.json");
		const run = await f.run("FIRST LOGIN EXPIRED"); transparent(f, run);
		// Claude Code asks again by itself before it gives up on the login.
		assert.deepEqual([...new Set(f.calls.map((c) => c.account))], ["first", "second"]);
		assert.equal(f.calls.at(-1).account, "second");
		assert.equal(f.calls.filter((c) => c.account === "second").length, 1);
		assert.ok(existsSync(marker));
		assert.match(f.log, /account first: the API refused its login/);

		// Later requests, from another daemon as well, do not start it.
		const before = f.calls.length;
		const next = await f.run("NEXT REQUEST"); transparent(f, next);
		const other = await f.run("OTHER DAEMON", {}, await f.daemon()); transparent(f, other);
		assert.deepEqual(f.calls.slice(before).map((c) => c.account), ["second", "second"]);
		assert.equal((f.log.match(/account=first /g) ?? []).length, 1);

		signIn(f.accounts[0].configDir, "renewed");
		const again = await f.run("SIGNED IN AGAIN"); transparent(f, again);
		assert.equal(f.calls.at(-1).account, "renewed");
		assert.ok(!existsSync(marker));
		assert.match(f.log, /account first: credentials changed, using it again/);
	} finally { await f.close(); }
});

test("a login refused after a tool call: the turn continues on the next login without repeating the tool", { timeout: 60000 }, async () => {
	const f = await fixture(({ res, body, account }) => {
		if (!resultText(body).length) success(res, body, [{ type: "tool_use", id: "toolu_effect", name: "mcp__custom-tools__effect", input: {} }]);
		else if (account === "first") expired(res);
		else success(res, body);
	}, {}, { env: NO_RENEWAL });
	try {
		const run = await f.run("DO ONE EFFECT"); transparent(f, run);
		assert.equal(f.toolCalls, 1);
		assert.equal(f.calls.at(-1).account, "second");
		assert.equal(f.calls.filter((c) => c.account === "second").length, 1);
		assert.ok(JSON.stringify(f.calls.at(-1).body.messages).includes("EFFECT DONE"));
		assert.equal(run.messages.filter((m) => m.type === "assistant").flatMap((m) => m.message.content).filter((b) => b.type === "tool_use").length, 1);
	} finally { await f.close(); }
});

for (const exhausted of ["error", "wait"]) test(`with every login refused the run fails at once and names them only in the daemon's log (exhausted: ${exhausted})`, { timeout: 60000 }, async () => {
	const ids = ["loginalpha", "loginbeta"];
	const f = await fixture(({ res }) => expired(res), { exhausted }, { env: NO_RENEWAL, ids });
	// Include the SDK initialization response, even when the turn failed.
	const told = (error) => {
		const child = f.children.at(-1);
		const session = f.frames.findLast((m) => m.session_id)?.session_id;
		return [error.message.split("\nDaemon log:")[0], child.stderrText, JSON.stringify(f.frames), session && existsSync(f.file(session)) ? readFileSync(f.file(session), "utf8") : ""].join("\n");
	};
	const refusedWithoutNames = (error) => {
		const text = told(error);
		assert.match(text, /the remote daemon stopped the run: Claude credentials expired \(401\); see the daemon's log/);
		for (const id of ids) assert.ok(!text.includes(id), `the client was told about ${id}`);
		assert.deepEqual(f.children.at(-1).verdict, { retry: false, status: 401 });
		return true;
	};
	try {
		await assert.rejects(f.run("NO LOGIN LEFT"), refusedWithoutNames);
		// Each login was tried once. The second, which takes the turn over, was first checked for the mod.
		assert.deepEqual(f.log.match(/account=\S+ session=\S+ recovery=\S+( check=true)?/g).map((l) => l.replace(/ session=\S+/, "")), ["account=loginalpha recovery=false", "account=loginbeta recovery=true check=true", "account=loginbeta recovery=true"]);
		assert.match(f.log, new RegExp(`no usable login for ${model}: sign in again \\(claude auth login\\) for loginalpha, loginbeta`));

		// Asking again starts no Claude Code and sends nothing to the API.
		const calls = f.calls.length;
		await assert.rejects(f.run("ASK AGAIN"), refusedWithoutNames);
		assert.equal(f.calls.length, calls);
		assert.equal(f.log.match(/worker pid=/g).length, 3);
		assert.equal(f.log.match(/no usable login/g).length, 1);
	} finally { await f.close(); }
});

test("a refused login does not turn waiting for another login's quota into a failure", { timeout: 60000 }, async () => {
	let limited = true;
	const f = await fixture(({ res, body, account }) => account === "second" ? expired(res) : limited ? quota(res, 2) : success(res, body), {}, { env: NO_RENEWAL });
	try {
		await assert.rejects(f.run("QUOTA AND EXPIRED"), /Claude quota exceeded: rate limit \(retry-after-ms=\d+\)/);
		assert.equal(f.children.at(-1).verdict, undefined);
		assert.deepEqual([...new Set(f.calls.map((c) => c.account))], ["first", "second"]);

		// A daemon that waits serves the request once the quota is back.
		limited = false;
		writeFileSync(f.accountsFile, JSON.stringify({ accounts: f.accounts, exhausted: "wait" }));
		const calls = f.calls.length;
		const run = await f.run("WAIT FOR THE QUOTA"); transparent(f, run);
		assert.deepEqual(f.calls.slice(calls).map((c) => c.account), ["first"]);
	} finally { await f.close(); }
});

test("pi replaces partial output after a tool result and resumes after restart", { timeout: 60000 }, async () => {
 const f = await fixture(({ res, body, account }) => {
  const hasEffect = resultText(body).some((b) => JSON.stringify(b.content).includes("EFFECT DONE"));
  if (!hasEffect) return success(res, body, [{ type: "tool_use", id: "toolu_pi_effect", name: "mcp__custom-tools__bash", input: { command: `printf X >> '${join(f.dir, "effect")}' ; printf 'EFFECT DONE'` } }]);
  if (account === "first") return success(res, body, [
   { type: "text", text: "DISCARDED PI PARTIAL" },
   { type: "tool_use", id: "toolu_pi_discarded", name: "mcp__custom-tools__bash", input: { command: `printf Y >> '${join(f.dir, "effect")}'` } },
  ], { partial: true });
  success(res, body);
 });
 const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
 async function pi(prompt, continued = false) {
  const proc = spawn(process.execPath, [cli, "-ne", "-e", resolve(here, "../.."), "--session-dir", join(f.dir, "pi-sessions"), "--tools", "bash", "--model", `claude-bridge/${model}`, ...(continued ? ["-c"] : []), "-p", prompt], {
   cwd: f.dir, stdio: ["ignore", "pipe", "pipe"],
   env: { ...process.env, PI_CODING_AGENT_DIR: join(f.dir, "pi-agent"), CLAUDE_CONFIG_DIR: join(f.dir, "client-config"), CLAUDE_BRIDGE_REMOTE: `ws+unix://${join(f.dir, "daemon-0.sock")}`, CLAUDE_BRIDGE_REMOTE_TOKEN: "test", CLAUDE_BRIDGE_DEBUG: "1", CLAUDE_BRIDGE_DEBUG_PATH: join(f.dir, "bridge.log") },
  });
  let output = ""; proc.stdout.on("data", (d) => { output += d; }); proc.stderr.on("data", (d) => { output += d; });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, 20000);
  console.log(`Waiting for pi PID ${proc.pid} to complete its prompt`);
  const [code] = await once(proc, "close"); clearTimeout(timer);
  assert.ok(!timedOut, output + f.log);
  assert.equal(code, 0, output + f.log);
  assert.match(output, /OK/);
 }
 try {
  await pi("Do the effect once.");
  assert.equal(readFileSync(join(f.dir, "effect"), "utf8"), "X");
  await pi("Thanks.", true);
  assert.equal(readFileSync(join(f.dir, "effect"), "utf8"), "X");
  assert.deepEqual(f.calls.map((c) => c.account), ["first", "first", "second", "second"]);
  assert.doesNotMatch(readFileSync(join(f.dir, "bridge.log"), "utf8"), /recording gap|WARNING: Claude Code's finished tool_use/);
  const sessions = readdirSync(join(f.dir, "pi-sessions")).filter((name) => name.endsWith(".jsonl"));
  assert.ok(sessions.length > 0);
  for (const name of sessions) assert.doesNotMatch(readFileSync(join(f.dir, "pi-sessions", name), "utf8"), /DISCARDED PI PARTIAL|toolu_pi_discarded/);
 } finally { await f.close(); }
});

test("sticky keeps the session's account until scheduling reloads to priority", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body }) => success(res, body));
 const configure = (scheduling, primaryPriority) => writeFileSync(f.accountsFile, JSON.stringify({
  accounts: f.accounts.map((a, i) => ({ ...a, priority: i === 0 ? primaryPriority : 100 })), scheduling,
 }));
 try {
  configure("sticky", 50);
  const first = await f.run("START ON SECOND"); transparent(f, first);
  configure("sticky", 200);
  const resumed = await f.run("KEEP SECOND DESPITE THE NEW PRIORITY", { resume: first.session }); transparent(f, resumed);
  const fresh = await f.run("A NEW SESSION USES THE HIGHEST PRIORITY"); transparent(f, fresh);
  configure("priority", 200);
  const switched = await f.run("PRIORITY NOW OVERRIDES STICKINESS", { resume: first.session }); transparent(f, switched);
  assert.equal(resumed.session, first.session);
  assert.equal(switched.session, first.session);
  assert.deepEqual(f.calls.map((c) => c.account), ["second", "second", "first", "first"]);
 } finally { await f.close(); }
});

test("priority reload reaches both daemons, preserves active work, and overrides sticky resume", { timeout: 30000 }, async () => {
 let release;
 const held = new Promise((resolve) => { release = resolve; });
 const f = await fixture(({ res, body, calls }) => calls.length === 1
  ? success(res, body, [{ type: "text", text: "PRIMARY STILL RUNNING" }], { afterDelta: () => held })
  : success(res, body));
 try {
  writeFileSync(f.accountsFile, JSON.stringify({ accounts: f.accounts.map((a, i) => ({ ...a, priority: i === 0 ? 100 : 50 })), exhausted: "error" }));
  const otherDaemon = await f.daemon();
  const running = f.run("KEEP THE ACTIVE WORKER");
  running.catch(() => {});
  await f.nextFrame((m) => m.type === "stream_event" && m.event.delta?.text === "PRIMARY STILL RUNNING");
  writeFileSync(`${f.accountsFile}.new`, JSON.stringify({ accounts: f.accounts.map((a, i) => ({ ...a, priority: i === 0 ? 50 : 100 })), exhausted: "error" }));
  renameSync(`${f.accountsFile}.new`, f.accountsFile);
  const other = await f.run("USE THE NEW PRIORITY", {}, otherDaemon); transparent(f, other);
  release();
  const first = await running; transparent(f, first);
  assert.equal(first.result.result, "PRIMARY STILL RUNNING");
  const resumed = await f.run("USE THE NEW PRIORITY IN THE SAME SESSION", { resume: first.session }); transparent(f, resumed);
  assert.equal(resumed.session, first.session);
  assert.deepEqual(f.calls.map((c) => c.account), ["first", "second", "second"]);
 } finally { release(); await f.close(); }
});

test("reload adds an account and resumes a waiting query without restarting the daemon", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body }) => success(res, body));
 try {
  writeFileSync(f.accountsFile, JSON.stringify({ accounts: [f.accounts[0]], exhausted: "wait" }));
  const pool = f.pool();
  pool.reject(pool.accounts[0], model, { resetsAt: Math.floor(Date.now() / 1000) + 60 });
  const running = f.run("CONTINUE WHEN AN ACCOUNT IS ADDED");
  running.catch(() => {});
  await f.nextFrame((m) => m.type === "control_response" && m.response.subtype === "success");
  assert.equal(f.calls.length, 0);
  writeFileSync(`${f.accountsFile}.new`, JSON.stringify({ accounts: [{ ...f.accounts[1], priority: 100, models: [model] }], exhausted: "error" }));
  renameSync(`${f.accountsFile}.new`, f.accountsFile);
  const result = await running; transparent(f, result);
  assert.deepEqual(f.calls.map((c) => c.account), ["second"]);
 } finally { await f.close(); }
});

test("reload from wait to error returns a rate limit for an already waiting query", { timeout: 30000 }, async () => {
 const f = await fixture(() => assert.fail("a blocked account reached the API"), { exhausted: "wait" });
 try {
  const pool = f.pool();
  for (const account of pool.accounts) pool.reject(account, model, { resetsAt: Math.floor(Date.now() / 1000) + 60 });
  const failed = assert.rejects(f.run("STOP WAITING AFTER CONFIG RELOAD"), /Claude quota exceeded: rate limit \(retry-after-ms=\d+\)/);
  failed.catch(() => {});
  await f.nextFrame((m) => m.type === "control_response" && m.response.subtype === "success");
  writeFileSync(f.accountsFile, JSON.stringify({ accounts: f.accounts, exhausted: "error" }));
  await failed;
  assert.equal(f.calls.length, 0);
  assert.equal(f.children[0].spawnCount, 1);
 } finally { await f.close(); }
});

test("unclassified Fable rejections do not exhaust Opus on the same accounts", { timeout: 30000 }, async () => {
 const f = await fixture(({ res, body }) => {
  if (!body.model.startsWith("claude-fable-")) return success(res, body);
  // A credit-gated rejection has no representative subscription window and
  // tells Claude Code not to retry the same account's request.
  res.writeHead(429, {
   "content-type": "application/json", "x-should-retry": "false",
   "anthropic-ratelimit-unified-status": "rejected",
   "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 86400),
   "anthropic-ratelimit-unified-overage-status": "rejected",
   "anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
  });
  res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Fable requires usage credits" } }));
 });
 try {
  await assert.rejects(f.run("REJECT FABLE", { model: "claude-fable-5-2[1m]" }), /Claude quota exceeded: rate limit \(retry-after-ms=\d+\)/);
  assert.deepEqual(f.calls.map((c) => c.account), ["first", "second"]);
  // Another daemon reads the persisted rejections, without any in-memory state.
  const otherDaemon = await f.daemon();
  const opus = await f.run("OPUS STILL HAS QUOTA", { model: "claude-opus-5-5[1m]" }, otherDaemon);
  transparent(f, opus);
  assert.deepEqual(f.calls.map((c) => c.account), ["first", "second", "first"]);
  assert.ok(f.calls.at(-1).body.model.startsWith("claude-opus-5-5"));
  await assert.rejects(f.run("FABLE IS STILL BLOCKED", { model: "claude-fable-5-2[1m]" }, otherDaemon), /Claude quota exceeded: rate limit/);
  assert.equal(f.calls.length, 3);
 } finally { await f.close(); }
});

test("exhaustion defaults to error and reports the earliest reset", { timeout: 30000 }, async () => {
 const f = await fixture(({ res }) => quota(res));
 try {
  await assert.rejects(f.run("EXHAUST ALL ACCOUNTS"), /Claude quota exceeded: rate limit \(retry-after-ms=\d+\)/);
  assert.deepEqual(f.calls.map((c) => c.account), ["first", "second"]);
  assert.equal(f.children[0].spawnCount, 1);
 } finally { await f.close(); }
});
