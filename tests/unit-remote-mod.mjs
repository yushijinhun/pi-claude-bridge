// The request edits of the daemon's mod (remote/context-mod/hooks/register.js),
// on request shapes Claude Code 2.1.346 sends: those of a model that takes
// system-role messages (Opus 5.5), and of one that does not (Haiku 4.5). The
// e2e suites in remote/test run the mod inside real Claude Code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RESUME_MARKER as MOD_MARKER, withoutIdentity, withoutResumeMarker } from "../remote/context-mod/hooks/register.js";
import { INLINE_PROMPT_ENV, RESUME_MARKER } from "../remote/protocol.mjs";

const cache = { type: "ephemeral", ttl: "1h" };
const text = (value, extra = {}) => ({ type: "text", text: value, ...extra });
const billing = text("x-anthropic-billing-header: cc_version=2.1.346.942; cc_entrypoint=sdk-ts;");
const pi = text("You are a coding assistant running inside pi.", { cache_control: cache });
const toolUse = { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "mcp__custom-tools__bash", input: {} }] };
const toolResult = (extra = {}) => ({ type: "tool_result", tool_use_id: "toolu_1", content: [text("done")], ...extra });
const marker = (extra = {}) => text(RESUME_MARKER, extra);
// Opus 5.5 and later: the effort rides in an empty system-role message.
const effort = { role: "system", content: [], output_config: { effort: "high" } };

/** The request after the mod's edit, and whether the mod changed it. */
function edited(body, edit) {
	const copy = structuredClone(body);
	return { changed: edit(copy), body: copy };
}

test("the daemon and its mod agree on the resume marker", () => {
	assert.equal(MOD_MARKER, RESUME_MARKER);
	assert.equal(INLINE_PROMPT_ENV.CLAUDE_CODE_RESUME_PROMPT, RESUME_MARKER);
});

test("the identity line leaves the system prompt, whichever Claude Code sends", () => {
	for (const identity of [
		"You are Claude Code, Anthropic's official CLI for Claude.",
		"You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
		"You are a Claude agent, built on Anthropic's Claude Agent SDK.",
	]) {
		const { changed, body } = edited({ system: [billing, text(identity, { cache_control: cache }), pi], messages: [] }, withoutIdentity);
		assert.equal(changed, true);
		assert.deepEqual(body.system, [billing, pi]);
	}
	// A prompt of pi's that quotes the line, or no line at all: nothing to do.
	for (const system of [[billing, text(`${pi.text}\nYou are Claude Code, Anthropic's official CLI for Claude.`)], [billing, pi], undefined, "a plain string"]) {
		const before = { system, messages: [] };
		assert.deepEqual(edited(before, withoutIdentity), { changed: false, body: before });
	}
	// Claude Code sends nothing else when the client has no prompt.
	assert.deepEqual(edited({ system: [text("You are a Claude agent, built on Anthropic's Claude Agent SDK.")] }, withoutIdentity).body, {});
});

test("a turn resumed after a tool result is the request the first login refused", () => {
	const refused = [{ role: "user", content: "run it" }, effort, toolUse, { role: "user", content: [toolResult({ cache_control: cache })] }];
	const resumed = [{ role: "user", content: "run it" }, effort, toolUse, { role: "user", content: [toolResult(), marker({ cache_control: cache })] }];
	assert.deepEqual(edited({ messages: resumed }, withoutResumeMarker), { changed: true, body: { messages: refused } });
});

test("a turn resumed at its prompt loses the marker, and the newline Claude Code put in front of it", () => {
	const refused = [{ role: "user", content: [text("first line\nsecond line", { cache_control: cache })] }, effort];
	const resumed = [{ role: "user", content: [text("first line\nsecond line\n"), marker({ cache_control: cache })] }, effort];
	assert.deepEqual(edited({ messages: resumed }, withoutResumeMarker), { changed: true, body: { messages: refused } });
});

test("later requests of the session carry no marker either", () => {
	// The turn went on after the switch, and the next prompt holds the cache breakpoint.
	const answer = { role: "assistant", content: [text("ok")] };
	const next = { role: "user", content: [text("next", { cache_control: cache })] };
	assert.deepEqual(
		edited({ messages: [{ role: "user", content: "run it" }, toolUse, { role: "user", content: [toolResult(), marker()] }, answer, next] }, withoutResumeMarker).body.messages,
		[{ role: "user", content: "run it" }, toolUse, { role: "user", content: [toolResult()] }, answer, next],
	);
	// Two switches in a row, then a prompt before any answer: Claude Code ends
	// each text block that another follows with a newline, the marker's too.
	assert.deepEqual(
		edited({ messages: [{ role: "user", content: [text("one\n"), text(`${RESUME_MARKER}\n`), text(`${RESUME_MARKER}\n`), text("two", { cache_control: cache })] }] }, withoutResumeMarker).body.messages,
		[{ role: "user", content: [text("one\n"), text("two", { cache_control: cache })] }],
	);
});

test("a marker alone in its message goes with the message when the user still has the last word", () => {
	// After a message sent mid-turn, which these models get in a system-role message.
	const steer = { role: "system", content: [text("The user sent a new message while you were working:\nfaster")] };
	const before = [{ role: "user", content: "run it" }, toolUse, { role: "user", content: [toolResult()] }];
	assert.deepEqual(
		edited({ messages: [...before, steer, { role: "user", content: [marker({ cache_control: cache })] }] }, withoutResumeMarker).body.messages,
		[...before, { role: "system", content: [text(steer.content[0].text, { cache_control: cache })] }],
	);
	assert.deepEqual(edited({ messages: [...before, steer, { role: "user", content: RESUME_MARKER }] }, withoutResumeMarker).body.messages, [...before, steer]);
});

test("the marker stays where removing it would leave the model's own message last", () => {
	const messages = [{ role: "user", content: "write it" }, { role: "assistant", content: [text("Half an ans")] }, { role: "user", content: [marker({ cache_control: cache })] }];
	assert.deepEqual(edited({ messages }, withoutResumeMarker), { changed: false, body: { messages } });
});

test("text that only quotes the marker is the user's", () => {
	const messages = [{ role: "user", content: `What does "${RESUME_MARKER}" mean?` }, { role: "assistant", content: [marker()] }, { role: "user", content: [toolResult({ content: [marker()] })] }];
	assert.deepEqual(edited({ messages }, withoutResumeMarker), { changed: false, body: { messages } });
});
