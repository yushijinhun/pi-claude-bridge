// What the remote daemon lets through of a worker's stream-json to the client
// (remote/client-output.mjs), on message shapes Claude Code chooses. The e2e
// suites in remote/test run the same code against real Claude Code; a Team
// login's initialize reply cannot be had there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { clientTranscript, ModNotStarted, readWorkerOutput, redactor } from "../remote/client-output.mjs";

const login = { email: "owner@example.com", organization: "00000000-0000-4000-8000-0000000000aa", configDir: "/home/b/.claude-accounts/work" };
const redact = redactor([login.email, login.organization, login.configDir, "/tmp/claude-remote-1000/cwd", undefined, "x"]);
const READY = { type: "system", subtype: "ui_log", plugin: "pi-remote-context", text: "ready" };

/** What the client gets of `frames`, written as one worker's stdout. */
function relay(frames) {
	const child = Object.assign(new EventEmitter(), { pid: 1, stdout: new PassThrough(), stderr: new PassThrough() });
	const received = [], failures = [], logged = [];
	const end = readWorkerOutput(child, "/a/project", (m) => received.push(m), (error) => failures.push(error), (line) => logged.push(line), redact);
	child.stdout.emit("data", Buffer.from(frames.map((m) => `${JSON.stringify(m)}\n`).join("")));
	end();
	return { received, failures, logged };
}

test("a Team login's initialize reply reaches the client without its account, organization or directories", () => {
	// Claude Code 2.1.346, with a later field that repeats the same values under another name.
	const reply = { type: "control_response", response: { subtype: "success", request_id: "init", response: {
		commands: [{ name: "compact", description: "Free up context" }],
		account: { email: login.email, organization: "Example Org", subscriptionType: "Claude Team", apiProvider: "firstParty" },
		user_output_styles_dir: `${login.configDir}/output-styles`,
		stored_login_organization_uuid: login.organization,
		pid: 42, claude_code_version: "2.1.346",
		some_later_field: { owner: login.email, organization_id: login.organization, dir: `${login.configDir}/x` },
	} } };
	const init = { type: "system", subtype: "init", cwd: "/tmp/claude-remote-1000/cwd", original_cwd: "/tmp/claude-remote-1000/cwd", session_id: "s", plugins: [{ name: "pi-remote-context", path: "/b/remote/context-mod" }], memory_paths: { auto: `${login.configDir}/projects/-tmp-claude-remote-1000-cwd/memory` } };
	const { received, failures } = relay([READY, reply, init]);
	assert.deepEqual(failures, []);
	const sent = JSON.stringify(received);
	for (const value of Object.values(login)) assert.ok(!sent.includes(value), value);
	assert.ok(!sent.includes("/tmp/claude-remote-1000"));
	assert.deepEqual(received[0].response.response, {
		commands: [{ name: "compact", description: "Free up context" }], account: {}, pid: 42, claude_code_version: "2.1.346",
		some_later_field: { owner: "[redacted]", organization_id: "[redacted]", dir: "[redacted]/x" },
	});
	assert.equal(received[1].cwd, "/a/project");
	assert.deepEqual(received[1].plugins, []);
});

test("a failure reaches the client in Claude Code's words, with the login's values replaced", () => {
	const text = "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.";
	const named = `API Error: 400 no access for ${login.email} (${login.organization})`;
	const synthetic = (t) => ({ type: "assistant", uuid: "u", isApiErrorMessage: true, error: "server_error", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: t }] } });
	const { received, logged } = relay([
		READY,
		synthetic(text), { type: "result", subtype: "success", is_error: true, api_error_status: 529, result: text, credential_expires_at: "2027-01-01T00:00:00Z" },
		synthetic(named), { type: "result", subtype: "error_during_execution", is_error: true, errors: [`ENOENT: no such file or directory, open '${login.configDir}/x.jsonl'`] },
		// A model's answer is never edited.
		{ type: "result", subtype: "success", is_error: false, result: `Write to ${login.email}.` },
	]);
	assert.equal(received[0].message.content[0].text, text);
	assert.deepEqual([received[1].result, received[1].api_error_status, "credential_expires_at" in received[1]], [text, 529, false]);
	assert.equal(received[2].message.content[0].text, "API Error: 400 no access for [redacted] ([redacted])");
	assert.deepEqual(received[3].errors, ["ENOENT: no such file or directory, open '[redacted]/x.jsonl'"]);
	assert.equal(received[4].result, `Write to ${login.email}.`);
	// The daemon's own log keeps what was replaced.
	assert.ok(logged.some((line) => line.includes(login.configDir)));
	// The copy of the session file the client keeps holds the same text.
	const rows = clientTranscript([synthetic(named), { type: "assistant", uuid: "v", message: { model: "claude-opus-5-5", content: [{ type: "text", text: login.email }] } }], "/a/project", redact);
	assert.deepEqual(rows.map((r) => r.message.content[0].text), ["API Error: 400 no access for [redacted] ([redacted])", login.email]);
});

test("without the mod's signal nothing after the initialize reply reaches the client", () => {
	const reply = { type: "control_response", response: { subtype: "success", request_id: "init", response: { account: { email: login.email } } } };
	const { received, failures } = relay([{ type: "system", subtype: "status", status: null }, reply, { type: "system", subtype: "init", cwd: "/b" }]);
	assert.deepEqual(received.map((m) => m.subtype), ["status"]);
	assert.equal(failures.length, 1);
	assert.ok(failures[0] instanceof ModNotStarted);
});

test("what a mod reports reaches the daemon's log once, and never the client", () => {
	const removed = { type: "system", subtype: "ui_log", plugin: "pi-remote-context", text: "removed attachment unit-test-kind" };
	const other = { ...removed, text: "removed attachment another-unit-test-kind" };
	const first = relay([READY, removed, removed, other]);
	assert.deepEqual(first.logged, ["Claude Code plugin pi-remote-context: removed attachment unit-test-kind", "Claude Code plugin pi-remote-context: removed attachment another-unit-test-kind"]);
	// Every Claude Code the daemon starts reports the same.
	const second = relay([READY, removed, other]);
	assert.deepEqual([second.logged, first.received, second.received], [[], [], []]);
});
