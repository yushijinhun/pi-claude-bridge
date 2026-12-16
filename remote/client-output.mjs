// What the daemon returns to pi. The mod controls what the model reads; Claude
// Code still records private metadata on disk and reports it over stream-json.
import { StringDecoder } from "node:string_decoder";

/** An error whose message is safe to send to the client. */
export class ClientError extends Error {}

/** Claude Code answered `initialize` without the mod's signal: its hooks did
 * not run, so what Claude Code adds to a conversation would reach the model. */
export class ModNotStarted extends ClientError {
	constructor() { super("Claude Code did not start the remote context mod; check the daemon's version and hook policy"); }
}

// A worker that came up without the mod, or that only checked for it, has no
// prompt and sends no request. Before it is stopped it gets this long for two
// things Claude Code begins with: fetching its organization's settings, which
// a cache from before those settings allowed the mod needs, and renewing a
// login that is about to expire, which must not be cut off.
export const SETTLE_MS = 2000;

/** Replaces the values the daemon knows are private (a login's address and
 * ids, B's directories) in text bound for the client. The longest goes first,
 * so a directory inside another is replaced whole. */
export function redactor(values) {
	const known = [...new Set(values.filter((v) => typeof v === "string" && v.length > 3))].sort((a, b) => b.length - a.length);
	return (text) => known.reduce((t, v) => t.replaceAll(v, "[redacted]"), text);
}
const unchanged = (text) => text;

/** Every string in a message of SDK metadata, through `redact`. */
function redactStrings(value, redact) {
	if (typeof value === "string") return redact(value);
	if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) value[k] = redactStrings(v, redact);
	return value;
}

/** Keep UUIDs (including parallel siblings) and skip removed parents. Also
 * used when checkpointing an interrupted worker before an account switch. */
export function filterRecords(records, keep) {
	const removed = new Map();
	const kept = records.filter((r) => {
		if (keep(r)) return true;
		if (r.uuid) removed.set(r.uuid, r.parentUuid);
		return false;
	});
	for (const r of kept) {
		if (!removed.has(r.parentUuid)) continue;
		const visited = new Set();
		while (removed.has(r.parentUuid)) {
			if (visited.has(r.parentUuid)) { r.parentUuid = null; break; }
			visited.add(r.parentUuid);
			r.parentUuid = removed.get(r.parentUuid);
		}
	}
	return kept;
}

const PRIVATE_RECORDS = new Set(["session-owner", "api-request-route", "api-request", "api-request-shape", "api-request-blob"]);
const PRIVATE_ATTACHMENTS = new Set(["environment", "session_context", "credential_org"]);

// Claude Code repeats an API failure in a synthetic assistant message (also
// saved on disk) and in the SDK result: its own wording, or the API's message
// after "API Error: <status>". The client gets that text, which names no login
// in any failure tried (remote/REPORT.md), with the known values replaced in
// case a later message does.
function redactAssistantError(m, redact) {
	if (m.type !== "assistant" || m.message?.model !== "<synthetic>" || !(m.isApiErrorMessage || m.is_api_error_message || m.error)) return;
	for (const block of Array.isArray(m.message.content) ? m.message.content : []) if (typeof block?.text === "string") block.text = redact(block.text);
}

/** Project a freshly parsed copy, never the worker's own file. On 2.1.321
 * even a suppressed attachment can have its original rendered text. Newer
 * versions also save the mod's answer separately for pre-existing rows. */
export function clientTranscript(records, cwd, redact = unchanged) {
	return filterRecords(records, (r) => {
		if (PRIVATE_RECORDS.has(r.type) || (r.type === "system" && r.subtype === "api_error")) return false;
		redactAssistantError(r, redact);
		if (r.type === "attachment") {
			const a = r.attachment;
			if (PRIVATE_ATTACHMENTS.has(a?.type === "attachment_answer" ? a.row?.type : a?.type)) return false;
		}
		if (typeof r.cwd === "string") r.cwd = cwd;
		delete r.gitBranch;
		return true;
	});
}

// Only edit SDK metadata and error text, never user text, model output or MCP
// payloads.
function clientFrame(m, cwd, ready, log, redact) {
	const control = m.type === "control_response" ? m.response : undefined;
	if (control?.subtype === "error") {
		log(`Claude Code control error: ${control.error}`);
		if (typeof control.error === "string") control.error = redact(control.error);
	}
	const reply = control?.response;
	const init = m.type === "system" && m.subtype === "init";
	// Require a signal from the running mod before acknowledging initialize
	// (and before any init without a control reply). Check replacement workers
	// too, even though their initialization never reaches the client.
	if (!ready && (reply?.account || init)) throw new ModNotStarted();
	if (reply) {
		if (reply.account) reply.account = {};
		delete reply.user_output_styles_dir;
		// Claude Code 2.1.346 adds it for a Team login.
		delete reply.stored_login_organization_uuid;
		// A field a later version adds can hold the same values under another name.
		redactStrings(reply, redact);
	}
	if (m.type === "system") redactStrings(m, redact);
	if (init) {
		m.cwd = cwd;
		delete m.original_cwd;
		delete m.additional_directories;
		delete m.messaging_socket_path;
		delete m.plugin_errors;
		m.plugins = [];
	}
	redactAssistantError(m, redact);
	if (m.type === "result") {
		delete m.credential_expires_at;
		if (m.is_error || m.subtype !== "success") {
			log(`Claude Code error: ${m.result ?? m.errors?.join("\n") ?? m.error}`);
			if (typeof m.result === "string") m.result = redact(m.result);
			if (Array.isArray(m.errors)) m.errors = m.errors.map((e) => (typeof e === "string" ? redact(e) : e));
			if (typeof m.error === "string") m.error = redact(m.error);
		}
	}
	return m;
}

// What mods reported so far. The context mod says in every Claude Code what
// it removed (context-mod/hooks/register.js); the daemon's log gets each line
// once.
const reported = new Set();
function report(log, line) {
	if (reported.has(line)) return;
	if (reported.size < 1000) reported.add(line);
	log(line);
}

/** Decode before relaying: a single frame can span many writes. A failed
 * decode must never fall back to forwarding the worker's raw bytes. `redact`
 * replaces what is private about the worker's login and B (redactor). */
export function readWorkerOutput(child, cwd, receive, fail, log, redact = unchanged) {
	const decoder = new StringDecoder("utf8");
	let buffered = "";
	let stopped = false;
	let ready = false;
	const line = (raw) => {
		if (!raw.trim()) return;
		const m = JSON.parse(raw);
		if (m.type === "system" && m.subtype === "ui_log") {
			if (m.plugin === "pi-remote-context" && m.text === "ready") ready = true;
			else report(log, `Claude Code plugin ${m.plugin}: ${m.text}`);
			return;
		}
		if (m.type !== "auth_status") receive(clientFrame(m, cwd, ready, log, redact));
	};
	child.stderr.on("data", (d) => log(`Claude Code pid=${child.pid}: ${d.toString().trimEnd()}`));
	child.stdout.on("data", (chunk) => {
		if (stopped) return;
		try {
			buffered += decoder.write(chunk);
			let end;
			while ((end = buffered.indexOf("\n")) >= 0) {
				const raw = buffered.slice(0, end);
				buffered = buffered.slice(end + 1);
				line(raw);
			}
			if (Buffer.byteLength(buffered) > 32 * 1024 * 1024) throw new ClientError("Claude output line is too large");
		} catch (error) { stopped = true; fail(error); }
	});
	return () => { if (!stopped) line(buffered + decoder.end()); };
}
