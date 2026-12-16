/**
 * A request the upstream refuses for good: the API refused Claude Code's login, or
 * the remote daemon has no usable login left. The provider call hears of it through
 * onResponse, as `x-should-retry: false` on the upstream's status, before its error
 * event. Retry policies such as pi-limits-wait read that header; without it they
 * repeat a request that only a new sign-in can fix.
 */
import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { SUBPROTOCOL } from "pi-claude-bridge-remote/protocol";
import activate, { __test } from "../src/index.js";

// The first activation registers the provider; a later one only re-reads the config.
let config;
const activateBridge = () => activate({ on: () => {}, registerProvider: (_name, c) => { config = c; }, registerTool: () => {} });
activateBridge();
const model = { ...config.models.find((m) => m.id === "claude-haiku-4-5"), api: config.api, provider: "claude-bridge" };

const user = { role: "user", content: "hi", timestamp: 0 };
let sessions = 0;
/** One provider call. The log holds its events and, between them, what onResponse heard. */
async function call({ onResponse, summary = false } = {}) {
	const log = [];
	// Async, like an after_provider_response handler: the report must finish before the error event.
	onResponse ??= async (response) => {
		await new Promise(setImmediate);
		log.push(`response ${response.status} x-should-retry=${response.headers["x-should-retry"]}`);
	};
	const stream = config.streamSimple(model, { messages: [user], tools: [] }, { sessionId: `pi-refused-${++sessions}`, onResponse, ...(summary ? { cacheRetention: "none" } : {}) });
	for await (const event of stream) log.push(event.type);
	return { log, result: await stream.result() };
}

describe("Claude Code's own report of a refused login", () => {
	afterEach(() => __test.setQuery(null));

	// Recorded from Claude Code 2.1.321 answering an OAuth login the API refuses with
	// 401, cut down to what the bridge reads (tests/int-cc-contracts.mjs pins the typed
	// field against the installed Claude Code).
	const expired = "Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.";
	const retry = (attempt) => ({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 570, error_status: 401, error: "authentication_failed" });
	const report = (text, extra) => ({
		type: "assistant", parent_tool_use_id: null, uuid: crypto.randomUUID(), is_api_error_message: true, ...extra,
		message: { id: crypto.randomUUID(), model: "<synthetic>", role: "assistant", type: "message", stop_reason: "stop_sequence", stop_sequence: "", content: [{ type: "text", text }], usage: { input_tokens: 0, output_tokens: 0 } },
	});
	const failed = (text, extra) => ({ type: "result", subtype: "success", is_error: true, result: text, terminal_reason: "api_error", num_turns: 1, ...extra });
	const refused = [retry(1), retry(2), report(expired, { error: "authentication_failed", api_error_status: 401 }), failed(expired, { api_error_status: 401 })];

	/** Claude Code ends with `messages`; the SDK then rejects the iteration, as it does after an error result. */
	function claudeCodeEndsWith(messages) {
		__test.setQuery(({ options }) => {
			const gen = (async function* () {
				yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume ?? crypto.randomUUID() };
				yield* messages;
				throw new Error(`Claude Code returned an error result: ${messages.at(-1).result}`);
			})();
			gen.interrupt = async () => {};
			gen.close = () => {};
			return gen;
		});
	}

	it("reaches the provider call as x-should-retry: false before the error event", async () => {
		claudeCodeEndsWith(refused);
		const { log, result } = await call();
		assert.deepEqual(log.slice(-2), ["response 401 x-should-retry=false", "error"], log.join(","));
		assert.equal(log.filter((entry) => entry.startsWith("response")).length, 1);
		assert.equal(result.stopReason, "error");
		assert.equal(result.errorMessage, expired);
	});

	// A login past its time limit fails before any request: Claude Code types it the
	// same way, with no HTTP status on either message (text abridged).
	it("is recognised by its typed field when Claude Code gives no status", async () => {
		const text = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`";
		claudeCodeEndsWith([report(text, { error: "authentication_failed" }), failed(text)]);
		const { log, result } = await call();
		assert.deepEqual(log.slice(-2), ["response 401 x-should-retry=false", "error"], log.join(","));
		assert.equal(result.errorMessage, text);
	});

	it("reaches a one-off summary call the same way", async () => {
		claudeCodeEndsWith(refused);
		const { log, result } = await call({ summary: true });
		assert.deepEqual(log.slice(-2), ["response 401 x-should-retry=false", "error"], log.join(","));
		assert.ok(result.errorMessage.includes(expired), result.errorMessage);
	});

	it("says nothing for failures that a retry can fix", async () => {
		const limited = "API Error: Server is temporarily limiting requests (not your usage limit): Rate limited";
		for (const messages of [
			[report(limited, { error: "rate_limit", api_error_status: 429 }), failed(limited, { api_error_status: 429 })],
			[report("API Error: 500 Internal server error", { error: "server_error", api_error_status: 500 }), failed("API Error: 500 Internal server error", { api_error_status: 500 })],
		]) {
			claudeCodeEndsWith(messages);
			const { log, result } = await call();
			assert.equal(result.stopReason, "error");
			assert.ok(!log.some((entry) => entry.startsWith("response")), log.join(","));
		}
	});

	it("still ends the turn when onResponse throws", async () => {
		claudeCodeEndsWith(refused);
		const { log, result } = await call({ onResponse: () => { throw new Error("consumer bug"); } });
		assert.equal(log.at(-1), "error");
		assert.equal(result.errorMessage, expired);
	});
});

// What remote/daemon.mjs sends for a pooled run when the API has refused every login
// that could serve the model (remote/test/e2e-pool.mjs runs the real daemon).
describe("a remote daemon with no usable login", async () => {
	const daemon = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => SUBPROTOCOL });
	await once(daemon, "listening");
	after(() => daemon.close());
	let exit;
	daemon.on("connection", (ws) => ws.once("message", () => {
		ws.send(JSON.stringify({ type: "spawned", pid: 4242 }));
		ws.send(JSON.stringify({ type: "exit", code: 1, signal: null, files: {}, ...exit }));
	}));
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json"), JSON.stringify({ provider: { remote: { url: `ws://127.0.0.1:${daemon.address().port}`, token: "t" } } }));
	activateBridge();
	const noLogin = { error: "Claude credentials expired (401); see the daemon's log", retry: false, status: 401 };

	for (const summary of [false, true]) it(`reaches ${summary ? "a one-off summary call" : "the provider call"} as x-should-retry: false before the error event`, async () => {
		exit = noLogin;
		const { log, result } = await call({ summary });
		assert.deepEqual(log.slice(-2), ["response 401 x-should-retry=false", "error"], log.join(","));
		assert.equal(result.errorMessage, "Failed to spawn Claude Code process: the remote daemon stopped the run: Claude credentials expired (401); see the daemon's log");
	});

	it("says nothing when the daemon stops a run for another reason", async () => {
		exit = { error: "could not return the session file: disk full" };
		const { log, result } = await call();
		assert.match(result.errorMessage, /the remote daemon stopped the run: could not return the session file/);
		assert.ok(!log.some((entry) => entry.startsWith("response")), log.join(","));
	});
});
