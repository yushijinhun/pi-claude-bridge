/**
 * provider.remote: Claude Code runs on another machine through the remote
 * spawner (pi-claude-bridge-remote). Nothing listens at the configured address,
 * so each query ends once the spawner has read its command line and failed to
 * connect.
 */
import { after, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { getSessionPath } from "cc-session-io";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { requestFromSdkArgs } from "pi-claude-bridge-remote/spawner";
import activate, { __test } from "../src/index.js";

// Its own agent dir, since the config is written: never the developer's.
const agentDir = mkdtempSync(join(tmpdir(), "claude-bridge-remote-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CLAUDE_CONFIG_DIR = join(agentDir, "claude");
after(() => rmSync(agentDir, { recursive: true, force: true }));
writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ provider: {
	remote: { url: "ws://127.0.0.1:1", token: "t" },
	autoMemoryEnabled: true, strictMcpConfig: false, pathToClaudeCodeExecutable: "/nonexistent/claude",
	userSettings: false, disableAllHooks: true,
} }));
let providerConfig;
activate({
	on: () => {},
	registerProvider: (_name, config) => { providerConfig = config; },
	registerTool: () => {},
});
const model = () => ({ ...providerConfig.models.find((m) => m.id === "claude-haiku-4-5"), api: providerConfig.api, provider: "claude-bridge" });
const turn = (messages = [{ role: "user", content: "hi", timestamp: 0 }]) => providerConfig.streamSimple(
	model(),
	{ messages, tools: [] },
	{ sessionId: `s-remote-${Math.random()}`, reasoning: "high" },
).result();

/** What the SDK hands the remote spawner for `run`: command line, environment, cwd;
 *  and the system prompt the bridge gave the SDK. */
async function spawnOptions(run) {
	let spawned, systemPrompt;
	__test.setQuery(({ prompt, options }) => {
		systemPrompt = options.systemPrompt;
		return query({ prompt, options: {
			...options,
			spawnClaudeCodeProcess: (spawn) => { spawned = spawn; return options.spawnClaudeCodeProcess(spawn); },
		} });
	});
	try { await run(); }
	finally { __test.setQuery(null); }
	assert.ok(spawned, "the SDK spawned Claude Code through the bridge");
	return { ...spawned, systemPrompt };
}

// The remote spawner refuses any command line the daemon would not build
// itself. Those five settings change it, so remote mode drops them. pi's prompt
// goes as the whole system prompt, as it does locally.
it("builds a provider query the remote daemon can run, whatever autoMemoryEnabled, strictMcpConfig, pathToClaudeCodeExecutable, userSettings and disableAllHooks say", async () => {
	const { args, env, systemPrompt } = await spawnOptions(() => turn([{ role: "system", content: "pi's prompt", timestamp: 0 }, { role: "user", content: "hi", timestamp: 0 }]));
	assert.equal(requestFromSdkArgs(args, env).session.inlinePrompt, undefined);
	assert.equal(systemPrompt, "pi's prompt");
});

// Such a prompt is written into the transcript and resumed, as locally (#274).
// The spawner reads that from the SDK's environment; the daemon sets the resume
// variables and --await-initialize (#306) itself.
it("resumes a prompt after a tool result from the transcript, with a command line the remote daemon can run", async () => {
	const call = { type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "a" } };
	const { args, env, cwd } = await spawnOptions(() => turn([
		{ role: "user", content: "read a", timestamp: 0 },
		{ role: "assistant", content: [call], provider: "claude-bridge", timestamp: 0 },
		{ role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "result-a" }], isError: false, timestamp: 0 },
		{ role: "user", content: "continue", timestamp: 0 },
	]));
	const { session } = requestFromSdkArgs(args, env);
	assert.equal(session.inlinePrompt, true);
	assert.ok(args.includes("--await-initialize"));
	const last = readFileSync(getSessionPath(session.resume, cwd, process.env.CLAUDE_CONFIG_DIR), "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1);
	assert.equal(last.type, "user");
	assert.match(JSON.stringify(last.message.content), /continue/);
});

// Summaries and direct pi-ai calls load user settings in safe mode locally;
// the daemon builds a summary's command line without them.
it("builds a one-off query the remote daemon can run", async () => {
	const { args, env } = await spawnOptions(() => getApiProvider("claude-bridge").streamSimple(
		model(),
		{ messages: [{ role: "user", content: [{ type: "text", text: "summarize" }], timestamp: 0 }] },
		{ reasoning: "high" },
	).result());
	assert.equal(requestFromSdkArgs(args, env).kind, "summary");
});

// The SDK adds stderr only to processes it starts itself, so the spawner
// reports its failures as a process that could not start.
it("tells pi why a remote run failed", async () => {
	const result = await turn();
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage, /^Failed to spawn Claude Code process: cannot reach the remote daemon at ws:\/\/127\.0\.0\.1:1 \(connect ECONNREFUSED/);
});
