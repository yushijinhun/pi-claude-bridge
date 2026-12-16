// What Claude Code adds to a conversation on its own, removed: the model reads
// pi's system prompt and pi's messages, and nothing about machine B or its
// login. The daemon gives this mod to every Claude Code it starts and serves
// no request without it (client-output.mjs ModNotStarted).

// The only attachment that passes: a message the user sent while the model
// was working, which Claude Code delivers as one.
const QUEUED = "queued_command";
// Claude Code follows such a message with a paragraph that begins here and
// names Claude Code. The line in front of the message, which says the user
// sent it mid-turn, stays.
const QUEUED_NOTE = "\n\nThis is how Claude Code surfaces messages the user sends mid-turn";
// Claude Code puts one of these in front of every system prompt: its own, the
// Agent SDK's with the preset, the Agent SDK's with a custom prompt.
const IDENTITY = new Set([
	"You are Claude Code, Anthropic's official CLI for Claude.",
	"You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.",
]);
// The text the daemon has Claude Code resume an interrupted turn with (the
// same constant in ../../protocol.mjs; a mod loads no file outside its folder).
export const RESUME_MARKER = "[pi-claude-bridge] Continue the interrupted turn.";

const MODEL_REQUEST = /\/v1\/messages(\?|$)/;
// How Claude Code 2.1.321 turns down a model request a mod edited: it runs
// with nonessential traffic off (protocol.mjs claudeCodeEnv), and until a
// later version that takes the login away from an edited request.
const EDIT_REFUSED = /credential is withheld/;

/** Removes Claude Code's identity line from the request's system blocks. */
export function withoutIdentity(body) {
	if (!Array.isArray(body.system)) return false;
	const kept = body.system.filter((block) => !IDENTITY.has(block?.text));
	if (kept.length === body.system.length) return false;
	if (kept.length) body.system = kept;
	else delete body.system;
	return true;
}

// Claude Code ends a text block with a newline when it puts another after it.
const isMarker = (block) => block?.type === "text" && (block.text === RESUME_MARKER || block.text === `${RESUME_MARKER}\n`);
const blocksOf = (message) => (typeof message?.content === "string" ? [{ type: "text", text: message.content }] : message?.content);
/** `blocks` with the cache breakpoint on the last one, unless that has its own. */
function withBreakpoint(blocks, breakpoint) {
	if (!breakpoint || blocks.at(-1).cache_control) return blocks;
	return [...blocks.slice(0, -1), { ...blocks.at(-1), cache_control: breakpoint }];
}

/**
 * Removes the resume marker from the request's user messages, so that a turn
 * resumed after an account switch, and every later request of its session,
 * reads as if no switch had happened. Claude Code appends the marker to the
 * last user message as a text block of its own, ends a text block in front of
 * it with a newline, and moves the request's cache breakpoint onto it; the
 * newline goes and the breakpoint moves back. A message that holds only the
 * marker is removed when the conversation still ends with a user message
 * without it, and stays as it is otherwise.
 */
export function withoutResumeMarker(body) {
	if (!Array.isArray(body.messages)) return false;
	const messages = [];
	let changed = false;
	for (const message of body.messages) {
		const blocks = message?.role === "user" ? blocksOf(message) : undefined;
		if (!Array.isArray(blocks) || !blocks.some(isMarker)) { messages.push(message); continue; }
		let kept = [];
		let breakpoint;
		for (const [index, block] of blocks.entries()) {
			if (!isMarker(block)) { kept.push(block); continue; }
			breakpoint = block.cache_control;
			if (!kept.length) continue;
			const before = kept.at(-1);
			const after = blocks.slice(index + 1).find((b) => !isMarker(b));
			if (before.type === "text" && before.text.length > 1 && before.text.endsWith("\n") && after?.type !== "text") kept[kept.length - 1] = { ...before, text: before.text.slice(0, -1) };
			kept = withBreakpoint(kept, breakpoint);
			breakpoint = undefined;
		}
		if (kept.length) messages.push({ ...message, content: kept });
		else {
			if (messages.findLast((m) => m?.role !== "system")?.role !== "user") { messages.push(message); continue; }
			const last = blocksOf(messages.at(-1));
			if (Array.isArray(last) && last.length) messages[messages.length - 1] = { ...messages.at(-1), content: withBreakpoint(last, breakpoint) };
		}
		changed = true;
	}
	if (changed) body.messages = messages;
	return changed;
}

// What the mod did, for the daemon's log; one line of a kind per Claude Code.
const noted = new Set();
function note($, text) {
	if (noted.has(text)) return;
	noted.add(text);
	$.ui.log(text);
}

export function register(on) {
	// The plugin can be listed even when its hooks are disabled. This hook
	// and the others are all subject to Claude Code's managed guard.
	on("classic.SessionStart", ($, event, next) => {
		$.ui.log("ready");
		return next(event);
	});

	// Claude Code skips a hook that throws, and what the hook would have
	// removed then reaches the model. Each .catch answers with the removal.

	// The blocks in front of a conversation's first message: instruction files,
	// the login's email, the date.
	on("prompt.context", async ($, event, next) => {
		const context = await next(event);
		for (const block of context.blocks) note($, `removed context ${block.name}`);
		return { ...context, blocks: [] };
	}).catch(() => ({ blocks: [] }));

	// Every message Claude Code injects for the model: B's environment and
	// date, the login, the model's name, and whatever a later version adds.
	// Also asked for the rows a session file holds, including those written
	// before this mod was installed.
	on("prompt.attachment", ($, event, next) => {
		if (event.type !== QUEUED) {
			note($, `removed attachment ${event.type}`);
			return { text: null };
		}
		const end = typeof event.text === "string" ? event.text.indexOf(QUEUED_NOTE) : -1;
		return end < 0 ? next(event) : next({ ...event, text: event.text.slice(0, end) });
	}).catch(($, event, next) => (event.type === QUEUED ? next(event) : { text: null }));

	// Claude Code's own model requests. One this hook cannot read or edit goes
	// out as Claude Code wrote it, and the daemon's log says so.
	on("http.fetch", async ($, event, next) => {
		if (!MODEL_REQUEST.test(event.url)) return next(event);
		if (typeof event.init?.body !== "string") {
			note($, "left a model request as it was: its body is not text");
			return next(event);
		}
		const body = JSON.parse(event.init.body);
		const identity = withoutIdentity(body);
		const marker = withoutResumeMarker(body);
		if (!identity && !marker) return next(event);
		let answer;
		try { answer = await next({ ...event, init: { ...event.init, body: JSON.stringify(body) } }); }
		catch (error) {
			if (!EDIT_REFUSED.test(String(error?.message))) throw error;
			note($, `left a model request as it was: ${error.message}`);
			return next(event);
		}
		if (identity) note($, "removed the identity line from a system prompt");
		if (marker) note($, "removed the resume marker from a request");
		return answer;
	}).catch(($, event, next) => {
		// A request that failed on its way is Claude Code's to retry.
		if (!next.called) note($, `left a model request as it was: ${next.error?.message ?? "the hook failed"}`);
		return next(event);
	});
}
