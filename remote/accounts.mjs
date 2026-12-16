import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync, readdirSync, renameSync, rmSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import os from "node:os";
import { MODEL } from "./protocol.mjs";
import { ClientError } from "./client-output.mjs";

// How long an account is passed over once Claude Code has started on it
// without the daemon's mod. What keeps the mod out (the organization's policy,
// managed settings on this machine) can change without any file changing here.
const MOD_RETRY_MS = 5 * 60_000;
// How long after a worker ran the mod the next one of its account is taken to
// run it too (trusted).
const MOD_TRUST_MS = 10 * 60_000;
// Claude Code renews a login as it starts when the login ends within five
// minutes (2.1.346). Twice that counts as a login about to be renewed.
const RENEWAL_MARGIN_MS = 10 * 60_000;

const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (v, allowed) => Object.keys(v).every((k) => allowed.includes(k));
const family = (model) => /claude-(opus|sonnet|haiku|fable)-/.exec(model)?.[1];

function limitScope(model, rateLimitType) {
	if (rateLimitType === "five_hour" || rateLimitType === "seven_day") return "all";
	// Missing/unknown windows and Extra Usage rejections do not establish that
	// other models have exhausted their included quota. Keep those exact-model.
	return /^seven_day_(opus|sonnet|haiku|fable)$/.exec(rateLimitType)?.[1] ?? `model-${model}`;
}

/** Limits live with the login, so daemons using the same login share cooldowns. */
export class AccountPool extends EventEmitter {
	constructor(file, privateDir, log = () => {}) {
		super();
		Object.assign(this, { file: resolve(file), privateDir, log });
		this.known = new Map();
		this.noLoginLogged = new Map();
		// Accounts whose Claude Code does not run the mod, each with the time it is
		// tried again, and those whose Claude Code ran it, each with the time it did.
		this.modMissing = new Map();
		this.modRan = new Map();
		this.source = readFileSync(this.file, "utf8");
		this.configure(this.source);
		// Stat polling also handles editors that replace the file by rename.
		// Selection re-reads it too, so new requests need not wait for the poll.
		this.changed = () => this.reload();
		watchFile(this.file, { persistent: false, interval: 500 }, this.changed);
	}

	configure(source) {
		const config = JSON.parse(source);
		if (!object(config) || !keys(config, ["accounts", "scheduling", "exhausted", "fallbackCooldownSeconds"]) || !Array.isArray(config.accounts) || !config.accounts.length) throw new Error("accounts file needs a nonempty accounts array");
		const scheduling = config.scheduling ?? "priority";
		const exhausted = config.exhausted ?? "error";
		const fallbackMs = (config.fallbackCooldownSeconds ?? 60) * 1000;
		if (!["priority", "sticky"].includes(scheduling)) throw new Error("scheduling must be priority or sticky");
		if (!["wait", "error"].includes(exhausted)) throw new Error("exhausted must be wait or error");
		if (!Number.isFinite(fallbackMs) || fallbackMs < 1000) throw new Error("fallbackCooldownSeconds must be at least 1");
		const ids = new Set(), dirs = new Set();
		const entries = config.accounts.map((entry) => {
			if (!object(entry) || !keys(entry, ["id", "configDir", "models", "priority"]) || typeof entry.id !== "string" || !entry.id || typeof entry.configDir !== "string" || !entry.configDir) throw new Error("each account needs id and configDir (and optionally models and priority)");
			if (entry.models !== undefined && (!Array.isArray(entry.models) || !entry.models.length || entry.models.some((m) => typeof m !== "string" || !MODEL.test(m)))) throw new Error(`account ${entry.id}: models must be a nonempty list of exact Claude model IDs (including [1m] where supported)`);
			if (entry.priority !== undefined && !Number.isSafeInteger(entry.priority)) throw new Error(`account ${entry.id}: priority must be a safe integer`);
			const expanded = entry.configDir.startsWith("~/") ? join(os.homedir(), entry.configDir.slice(2)) : entry.configDir;
			const configDir = this.privateDir(isAbsolute(expanded) ? expanded : resolve(dirname(this.file), expanded));
			if (ids.has(entry.id) || dirs.has(configDir)) throw new Error("accounts must have distinct ids and config directories");
			ids.add(entry.id); dirs.add(configDir);
			const limitsDir = this.privateDir(join(configDir, "claude-remote", "limits"));
			return { id: entry.id, configDir, limitsDir, models: entry.models, priority: entry.priority ?? 0 };
		});
		// Apply only after the entire file validates. Reuse account objects so
		// running workers retain their counts, even across removal/readdition.
		this.accounts = entries.map((entry) => {
			const account = this.known.get(entry.configDir) ?? { active: 0 };
			Object.assign(account, entry);
			this.known.set(entry.configDir, account);
			return account;
		});
		this.scheduling = scheduling;
		this.exhausted = exhausted;
		this.fallbackMs = fallbackMs;
	}

	reload() {
		let source;
		try {
			source = readFileSync(this.file, "utf8");
			if (source === this.source) { this.lastError = null; return false; }
			this.configure(source);
		} catch (error) {
			if (this.lastError !== error.message) this.log(`accounts file reload ignored (${this.file}): ${error.message}; keeping the last valid config`);
			this.lastError = error.message;
			return false;
		}
		this.source = source;
		this.lastError = null;
		this.log(`reloaded accounts file ${this.file}`);
		this.emit("reload");
		return true;
	}

	close() {
		unwatchFile(this.file, this.changed);
	}

	eligible(model) {
		return this.accounts.filter((a) => !a.models || a.models.includes(model));
	}

	/** A fingerprint of the login's stored credentials; null when it keeps none in its directory. */
	credentials(account) {
		try { return createHash("sha256").update(readFileSync(join(account.configDir, ".credentials.json"))).digest("hex"); } catch { return null; }
	}

	refusalFile(account) {
		return join(dirname(account.limitsDir), "login-refused.json");
	}

	/** What refuse() recorded for the login, or null. */
	refusal(account) {
		try {
			const note = JSON.parse(readFileSync(this.refusalFile(account), "utf8"));
			return object(note) ? note : null;
		} catch { return null; }
	}

	/** Record that the API refused the login. It is left out until its
	 *  credentials change (a new sign-in, or a token Claude Code renewed), as
	 *  another request with the same ones gets the same answer. Call this once
	 *  Claude Code has exited, so the fingerprint covers what it wrote last. */
	refuse(account) {
		const file = this.refusalFile(account);
		const temp = `${file}.${randomUUID()}.tmp`;
		writeFileSync(temp, JSON.stringify({ credentials: this.credentials(account), at: Date.now() }), { mode: 0o600 });
		renameSync(temp, file);
		this.log(`account ${account.id}: the API refused its login; not used until its credentials change`);
	}

	/** Whether the credentials the API refused are still the login's own. */
	refused(account, now = Date.now()) {
		const note = this.refusal(account);
		if (!note) return false;
		const current = this.credentials(account);
		const same = note.credentials === current;
		// A login kept outside its directory (a keychain) shows no change here,
		// so it gets another try after the fallback cooldown.
		if (same && (current !== null || now < note.at + this.fallbackMs)) return true;
		rmSync(this.refusalFile(account), { force: true });
		this.log(`account ${account.id}: ${same ? "trying its login again" : "credentials changed, using it again"}`);
		return false;
	}

	/** Name, in the daemon's log, the logins that need a new sign-in: once per
	 *  outage, as every request made meanwhile ends here. The refusals' times
	 *  tell a new outage from the one already logged. */
	noLogin(model) {
		const accounts = this.eligible(model);
		const outage = accounts.map((a) => `${a.configDir} ${this.refusal(a)?.at}`).join("\n");
		if (this.noLoginLogged.get(model) === outage) return;
		this.noLoginLogged.set(model, outage);
		this.log(`no usable login for ${model}: sign in again (claude auth login) for ${accounts.map((a) => a.id).join(", ")}`);
	}

	/** Claude Code on this login started without the daemon's mod, also after it
	 *  was given time to fetch its organization's settings. The log names the
	 *  account once, until a worker of it runs the mod again. */
	withoutMod(account, now = Date.now()) {
		if (!this.modMissing.has(account)) this.log(`account ${account.id}: Claude Code does not run the remote context mod; passed over and tried again every ${MOD_RETRY_MS / 60_000} minutes (see "Team and Enterprise logins" in remote/README.md)`);
		this.modMissing.set(account, now + MOD_RETRY_MS);
	}

	/** A worker of the account ran the mod. */
	withMod(account, now = Date.now()) {
		this.modRan.set(account, now);
		if (this.modMissing.delete(account)) this.log(`account ${account.id}: Claude Code runs the remote context mod again`);
	}

	/** A worker of the account started without the mod. */
	distrust(account) {
		this.modRan.delete(account);
	}

	/** Whether Claude Code starts on the account without renewing its login,
	 *  as far as the daemon can tell: a login kept outside its directory (a
	 *  keychain) counts as one that needs no renewal. */
	loginFresh(account, now = Date.now()) {
		try {
			const expiresAt = JSON.parse(readFileSync(join(account.configDir, ".credentials.json"), "utf8")).claudeAiOauth?.expiresAt;
			return !(typeof expiresAt === "number" && expiresAt < now + RENEWAL_MARGIN_MS);
		} catch { return true; }
	}

	/** Whether a worker that resumes a turn may start on the account at once:
	 *  Claude Code ran the mod there a moment ago, and renews no login now. */
	trusted(account, now = Date.now()) {
		return this.modRan.get(account) > now - MOD_TRUST_MS && this.loginFresh(account, now);
	}

	/** When the account can serve `model` again: 0 for now, Infinity while its
	 *  login is refused or its Claude Code runs without the mod. */
	blockedUntil(account, model, now = Date.now()) {
		if (this.refused(account, now) || this.modMissing.get(account) > now) return Infinity;
		let until = 0;
		for (const name of readdirSync(account.limitsDir)) {
			const match = /^(all|opus|sonnet|haiku|fable|model-.+)-(\d+)\.json$/.exec(name);
			if (!match) continue;
			const reset = Number(match[2]);
			if (reset <= now) { rmSync(join(account.limitsDir, name), { force: true }); continue; }
			if (match[1] === "all" || match[1] === family(model) || match[1] === `model-${model}`) until = Math.max(until, reset);
		}
		return until;
	}

	/** The account to use now. With none, `soonest` is the one that frees up
	 *  first, at `until`; `until` is Infinity when no wait frees any, and
	 *  `withoutMod` says that the missing mod keeps one of them out. `skip`
	 *  holds accounts the caller's run must not use again. */
	select(model, preferred, skip) {
		this.reload();
		const eligible = this.eligible(model);
		if (!eligible.length) throw new ClientError(`no account supports ${model}`);
		const now = Date.now();
		const blocked = new Map(eligible.map((a) => [a, skip?.has(a) ? Infinity : this.blockedUntil(a, model, now)]));
		const available = eligible.filter((a) => blocked.get(a) <= now);
		const priority = Math.max(...available.map((a) => a.priority));
		const first = available.filter((a) => a.priority === priority);
		const sticky = this.scheduling === "sticky" ? available.find((a) => a.configDir === preferred) : undefined;
		const account = sticky ?? first.find((a) => a.configDir === preferred) ?? first.sort((a, b) => a.active - b.active)[0];
		if (account) return { account, until: 0 };
		const soonest = eligible.reduce((a, b) => (blocked.get(b) < blocked.get(a) ? b : a));
		return { account, until: blocked.get(soonest), soonest, withoutMod: eligible.some((a) => this.modMissing.get(a) > now) };
	}

	reject(account, model, info = {}) {
		this.reload();
		const scope = limitScope(model, info.rateLimitType);
		const now = Date.now();
		const reported = Number(info.resetsAt ?? info.overageResetsAt) * 1000;
		const until = Math.ceil(Number.isFinite(reported) && reported > now ? reported + 1000 : now + this.fallbackMs);
		// Immutable markers avoid lost updates between simultaneous daemons.
		const file = join(account.limitsDir, `${scope}-${until}.json`);
		const temp = `${file}.${randomUUID()}.tmp`;
		writeFileSync(temp, JSON.stringify({ model, rateLimitType: info.rateLimitType, until }), { mode: 0o600 });
		renameSync(temp, file);
		return until;
	}
}

export function quotaInfo(message, records = []) {
	if (message.type === "rate_limit_event") {
		const info = message.rate_limit_info;
		return info?.status === "rejected" && !info.isUsingOverage && !info.overageInUse ? info : null;
	}
	// API-key throttling also produces api_retry/429. Only a subscription window
	// recorded by CC establishes that changing logins can help.
	if ((message.type === "system" && message.subtype === "api_retry" && message.error_status === 429) || (message.type === "assistant" && message.message?.model === "<synthetic>" && message.api_error_status === 429) || (message.type === "result" && message.is_error)) {
		const info = records.findLast((r) => r.type === "system" && r.subtype === "api_error" && r.error?.status === 429)?.error?.rateLimits;
		if (info?.rateLimitType) return info;
		// A failed SSE stream can carry 429 without a rate-limit event or reset.
		if (message.api_error_status === 429) return {};
	}
	return null;
}
