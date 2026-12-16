import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountPool, quotaInfo } from "../remote/accounts.mjs";

function fixture(t, config = {}, log) {
	const dir = mkdtempSync(join(tmpdir(), "accounts-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "pool.json");
	const privateDir = (path) => { mkdirSync(path, { recursive: true }); return realpathSync(path); };
	const accounts = [{ id: "first", configDir: "first" }, { id: "second", configDir: "second" }];
	writeFileSync(file, JSON.stringify({ accounts, ...config }));
	const pool = new AccountPool(file, privateDir, log);
	t.after(() => pool.close());
	return { file, privateDir, pool };
}

test("account eligibility distinguishes model families and extended context", (t) => {
	const { pool } = fixture(t, { accounts: [{ id: "small@example.com / Unicode \u{1F642}", configDir: "small", models: ["claude-sonnet-5-5"] }, { id: "large+context@example.com\n(1M context)", configDir: "large", models: ["claude-sonnet-5-5[1m]", "claude-opus-5-5"] }] });
	assert.equal(pool.select("claude-sonnet-5-5").account.id, "small@example.com / Unicode \u{1F642}");
	assert.equal(pool.select("claude-sonnet-5-5[1m]").account.id, "large+context@example.com\n(1M context)");
	assert.throws(() => pool.select("claude-haiku-5-5"), /no account supports/);
});

test("cooldowns share login state across pools, respect scope, and expire", (t) => {
	const { pool, file, privateDir } = fixture(t);
	const other = new AccountPool(file, privateDir);
	t.after(() => other.close());
	const first = pool.accounts[0];
	const until = pool.reject(first, "claude-opus-5-5", { rateLimitType: "seven_day_opus", resetsAt: Date.now() / 1000 + 60 });
	assert.equal(other.select("claude-opus-5-5").account.id, "second");
	assert.equal(other.select("claude-sonnet-5-5").account.id, "first");
	other.reject(other.accounts[1], "claude-opus-5-5", { rateLimitType: "five_hour", resetsAt: Date.now() / 1000 + 120 });
	assert.equal(pool.select("claude-opus-5-5").account, undefined);
	assert.equal(pool.select("claude-opus-5-5").until, until);
	assert.equal(pool.blockedUntil(first, "claude-opus-5-5", until + 1), 0);
});

test("unclassified and overage rejections only block the exact requested model across pools", (t) => {
	const { pool, file, privateDir } = fixture(t);
	const other = new AccountPool(file, privateDir);
	t.after(() => other.close());
	const first = pool.accounts[0];
	const resetsAt = Math.floor(Date.now() / 1000) + 86400;
	for (const rateLimitType of [undefined, "unknown_window", "overage", "seven_day_overage_included"]) {
		pool.reject(first, "claude-fable-5-2[1m]", { rateLimitType, resetsAt });
		assert.equal(other.select("claude-fable-5-2[1m]").account.id, "second");
		for (const model of ["claude-opus-5-5", "claude-opus-5-5[1m]", "claude-fable-5-2", "claude-fable-5-1[1m]"]) {
			assert.equal(other.select(model).account.id, "first", `${rateLimitType}: ${model}`);
		}
	}
	// Equal resets for two model rejections must not overwrite each other.
	const until = other.reject(other.accounts[0], "claude-opus-5-5[1m]", { resetsAt });
	assert.equal(pool.select("claude-fable-5-2[1m]").account.id, "second");
	assert.equal(pool.select("claude-opus-5-5[1m]").account.id, "second");
	assert.equal(pool.select("claude-opus-5-5").account.id, "first");
	assert.equal(pool.blockedUntil(first, "claude-fable-5-2[1m]", until + 1), 0);
	assert.equal(pool.blockedUntil(first, "claude-opus-5-5[1m]", until + 1), 0);
});

test("explicit subscription windows still block all models or the reported family", (t) => {
	const { pool } = fixture(t);
	const [first, second] = pool.accounts;
	for (const rateLimitType of ["five_hour", "seven_day"]) {
		const until = pool.reject(first, "claude-fable-5-2[1m]", { rateLimitType, resetsAt: Date.now() / 1000 + 60 });
		for (const model of ["claude-opus-5-5", "claude-opus-5-5[1m]", "claude-sonnet-5-5", "claude-fable-5-2"]) {
			assert.equal(pool.select(model).account, second);
		}
		pool.blockedUntil(first, "claude-fable-5-2[1m]", until + 1);
	}
	pool.reject(first, "claude-opus-5-5[1m]", { rateLimitType: "seven_day_opus", resetsAt: Date.now() / 1000 + 60 });
	assert.equal(pool.select("claude-opus-5-5").account, second);
	assert.equal(pool.select("claude-opus-4-6[1m]").account, second);
	assert.equal(pool.select("claude-sonnet-5-5").account, first);
});

test("sticky scheduling keeps a lower-priority account until blocked or ineligible", (t) => {
	const { pool } = fixture(t, { scheduling: "sticky", accounts: [{ id: "first", configDir: "first", priority: 100 }, { id: "second", configDir: "second", priority: 50, models: ["claude-opus-5-5"] }] });
	const second = pool.accounts[1];
	second.active = 5;
	assert.equal(pool.select("claude-opus-5-5").account.id, "first");
	assert.equal(pool.select("claude-opus-5-5", second.configDir).account, second);
	assert.equal(pool.select("claude-sonnet-5-5", second.configDir).account.id, "first");
	pool.reject(second, "claude-opus-5-5");
	assert.equal(pool.select("claude-opus-5-5", second.configDir).account.id, "first");
});

test("higher priority overrides sticky preference and load, then falls back until reset", (t) => {
	const { pool } = fixture(t, { accounts: [{ id: "primary", configDir: "primary", priority: 100 }, { id: "backup", configDir: "backup", priority: 50 }] });
	const [primary, backup] = pool.accounts;
	assert.equal(pool.scheduling, "priority");
	assert.equal(pool.exhausted, "error");
	primary.active = 5;
	assert.equal(pool.select("claude-opus-5-5", backup.configDir).account, primary);
	const until = pool.reject(primary, "claude-opus-5-5");
	assert.equal(pool.select("claude-opus-5-5", primary.configDir).account, backup);
	pool.blockedUntil(primary, "claude-opus-5-5", until + 1);
	assert.equal(pool.select("claude-opus-5-5", backup.configDir).account, primary);
});

test("atomic config replacement reloads automatically and preserves running account state", { timeout: 10000 }, async (t) => {
	const { pool, file } = fixture(t);
	const first = pool.accounts[0];
	first.active = 2;
	pool.reject(first, "claude-opus-5-5", { rateLimitType: "seven_day_opus", resetsAt: Date.now() / 1000 + 60 });
	const changed = once(pool, "reload", { signal: AbortSignal.timeout(5000) });
	writeFileSync(`${file}.new`, JSON.stringify({ accounts: [{ id: "renamed", configDir: "first", priority: 100, models: ["claude-opus-5-5"] }, { id: "second", configDir: "second", priority: 50 }], scheduling: "sticky", exhausted: "error", fallbackCooldownSeconds: 12 }));
	renameSync(`${file}.new`, file);
	await changed;
	assert.equal(pool.accounts[0], first);
	assert.equal(first.active, 2);
	assert.equal(pool.exhausted, "error");
	assert.equal(pool.fallbackMs, 12000);
	assert.equal(pool.scheduling, "sticky");
	assert.equal(pool.select("claude-opus-5-5").account.id, "second");
	assert.equal(pool.select("claude-sonnet-5-5").account.id, "second");

	writeFileSync(file, JSON.stringify({ accounts: [{ id: "second", configDir: "second" }] }));
	assert.equal(pool.select("claude-opus-5-5").account.id, "second");
	assert.equal(pool.scheduling, "priority");
	writeFileSync(file, JSON.stringify({ accounts: [{ id: "first", configDir: "first", priority: 100 }, { id: "second", configDir: "second" }] }));
	assert.equal(pool.select("claude-sonnet-5-5").account, first);
	assert.equal(first.active, 2);
	assert.equal(first.models, undefined);
	assert.equal(pool.select("claude-opus-5-5").account.id, "second");
});

test("an invalid or missing replacement keeps the last valid config until repaired", (t) => {
	const logs = [];
	const { pool, file } = fixture(t, { scheduling: "sticky", exhausted: "wait" }, (line) => logs.push(line));
	const first = pool.accounts[0];
	writeFileSync(file, JSON.stringify({ accounts: [{ id: "changed", configDir: "first", priority: 100 }, { id: "invalid", configDir: "second", priority: "bad" }], exhausted: "error", fallbackCooldownSeconds: 1 }));
	assert.equal(pool.select("claude-opus-5-5").account, first);
	assert.equal(first.id, "first");
	assert.equal(first.priority, 0);
	assert.equal(pool.exhausted, "wait");
	assert.equal(pool.scheduling, "sticky");
	assert.equal(pool.fallbackMs, 60000);
	writeFileSync(file, '{"accounts":');
	assert.equal(pool.select("claude-opus-5-5").account, first);
	rmSync(file);
	assert.equal(pool.select("claude-opus-5-5").account, first);
	assert.ok(logs.some((line) => line.includes("keeping the last valid config")));
	writeFileSync(file, JSON.stringify({ accounts: [{ id: "repaired", configDir: "second", priority: 100 }], exhausted: "error" }));
	assert.equal(pool.select("claude-opus-5-5").account.id, "repaired");
	assert.equal(pool.exhausted, "error");
});

test("invalid account configurations fail at startup", (t) => {
	const { file, privateDir } = fixture(t);
	for (const config of [
		{ accounts: [] },
		{ accounts: [{ id: "a", configDir: "a", env: {} }] },
		{ accounts: [{ id: "", configDir: "a" }] },
		{ accounts: [{ id: 123, configDir: "a" }] },
		{ accounts: [{ id: "a", configDir: "a" }, { id: "b", configDir: "./a" }] },
		{ accounts: [{ id: "a", configDir: "a", models: ["*"] }] },
		...["100", 1.5, null, Number.MAX_SAFE_INTEGER + 1].map((priority) => ({ accounts: [{ id: "a", configDir: "a", priority }] })),
		{ accounts: [{ id: "a", configDir: "a" }], exhausted: "skip" },
		{ accounts: [{ id: "a", configDir: "a" }], scheduling: "round-robin" },
	]) {
		writeFileSync(file, JSON.stringify(config));
		assert.throws(() => new AccountPool(file, privateDir));
	}
});

test("a refused login stays out until its credentials change, for every pool using it", (t) => {
	const logs = [];
	const { pool, file, privateDir } = fixture(t, {}, (line) => logs.push(line));
	const other = new AccountPool(file, privateDir);
	t.after(() => other.close());
	const first = pool.accounts[0];
	const model = "claude-opus-5-5";
	const credentials = join(first.configDir, ".credentials.json");
	const marker = join(first.configDir, "claude-remote", "login-refused.json");
	writeFileSync(credentials, '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-old"}}');
	pool.refuse(first);
	// The marker identifies the credentials without holding them.
	assert.equal(statSync(marker).mode & 0o777, 0o600);
	assert.match(JSON.parse(readFileSync(marker, "utf8")).credentials, /^[0-9a-f]{64}$/);
	assert.ok(!readFileSync(marker, "utf8").includes("sk-ant"));
	assert.equal(pool.blockedUntil(first, model), Infinity);
	assert.equal(other.select(model).account.id, "second");
	// It covers every model, and no amount of time lifts it.
	assert.equal(other.select("claude-sonnet-5-5").account.id, "second");
	assert.equal(other.blockedUntil(other.accounts[0], model, Date.now() + 365 * 86400_000), Infinity);
	// The same bytes written again are the same login.
	writeFileSync(credentials, '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-old"}}');
	assert.equal(other.select(model).account.id, "second");
	assert.ok(existsSync(marker));

	writeFileSync(credentials, '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-new"}}');
	assert.equal(other.select(model).account.id, "first");
	assert.ok(!existsSync(marker));
	assert.equal(pool.select(model).account, first);

	// Removing the credentials (claude auth logout) and signing in again also counts as a change.
	pool.refuse(first);
	rmSync(credentials);
	assert.equal(pool.blockedUntil(first, model), 0);
	pool.refuse(first);
	writeFileSync(credentials, '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-new"}}');
	assert.equal(pool.select(model).account, first);
	assert.equal(logs.filter((line) => line.includes("account first: the API refused its login")).length, 3);
});

test("a refused login with no credentials file is tried again after the fallback cooldown", (t) => {
	const { pool } = fixture(t, { fallbackCooldownSeconds: 30 });
	const first = pool.accounts[0];
	const model = "claude-opus-5-5";
	const marker = join(first.configDir, "claude-remote", "login-refused.json");
	const now = Date.now();
	pool.refuse(first);
	assert.equal(JSON.parse(readFileSync(marker, "utf8")).credentials, null);
	assert.equal(pool.blockedUntil(first, model, now + 29_000), Infinity);
	assert.equal(pool.select(model).account.id, "second");
	assert.equal(pool.blockedUntil(first, model, now + 31_000), 0);
	assert.ok(!existsSync(marker));
	// A sign-in that does write the file lifts it at once.
	pool.refuse(first);
	writeFileSync(join(first.configDir, ".credentials.json"), "{}");
	assert.equal(pool.select(model).account, first);
});

test("selection leaves out logins refused in the caller's run and tells when no wait can help", async (t) => {
	const logs = [];
	const { pool } = fixture(t, { accounts: [{ id: "first", configDir: "first", priority: 100 }, { id: "second", configDir: "second" }, { id: "sonnet-only", configDir: "third", models: ["claude-sonnet-5-5"] }] }, (line) => logs.push(line));
	const [first, second] = pool.accounts;
	const model = "claude-opus-5-5";
	for (const account of [first, second]) writeFileSync(join(account.configDir, ".credentials.json"), account.id);
	assert.equal(pool.select(model, undefined, new Set([first])).account, second);
	// Sticky preference does not bring a skipped account back.
	pool.scheduling = "sticky";
	assert.equal(pool.select(model, first.configDir, new Set([first])).account, second);
	pool.scheduling = "priority";
	const all = pool.select(model, undefined, new Set([first, second]));
	assert.deepEqual([all.account, all.until], [undefined, Infinity]);

	// One account waits for quota, the other needs a sign-in: the wait is the quota's.
	const until = pool.reject(first, model, { rateLimitType: "five_hour", resetsAt: Date.now() / 1000 + 60 });
	pool.refuse(second);
	assert.deepEqual(pool.select(model), { account: undefined, until, soonest: first, withoutMod: false });
	assert.equal(pool.select(model, undefined, new Set([first])).until, Infinity);

	pool.refuse(first);
	assert.equal(pool.select(model).until, Infinity);
	// The login for another model is not part of this model's notice, and the notice is not repeated.
	const notices = () => logs.filter((line) => line.startsWith("no usable login"));
	pool.noLogin(model);
	pool.noLogin(model);
	assert.deepEqual(notices(), [`no usable login for ${model}: sign in again (claude auth login) for first, second`]);
	// A sign-in that the API refuses again is a new outage.
	writeFileSync(join(second.configDir, ".credentials.json"), "signed in again");
	assert.equal(pool.select(model).account, second);
	await new Promise((resolve) => setTimeout(resolve, 2));
	pool.refuse(second);
	pool.noLogin(model);
	pool.noLogin(model);
	assert.equal(notices().length, 2);
});

test("an account whose Claude Code runs without the mod is passed over, then tried again", (t) => {
	const logs = [];
	const { pool } = fixture(t, {}, (line) => logs.push(line));
	const [first, second] = pool.accounts;
	const model = "claude-opus-5-5";
	pool.withoutMod(first);
	pool.withoutMod(first);
	assert.equal(pool.select(model).account, second);
	// The other account waits for quota: the wait is the quota's. With no other account, no wait helps.
	const until = pool.reject(second, model, { rateLimitType: "five_hour", resetsAt: Date.now() / 1000 + 60 });
	assert.deepEqual(pool.select(model), { account: undefined, until, soonest: second, withoutMod: true });
	assert.equal(pool.select(model, undefined, new Set([second])).until, Infinity);
	// Five minutes later the account is tried again. The log names it once per outage.
	pool.withoutMod(first, Date.now() - 5 * 60_000 - 1);
	assert.equal(pool.select(model).account, first);
	// A worker that resumes a turn starts at once only where the mod just ran and no login is renewed.
	assert.equal(pool.trusted(first), false);
	pool.withMod(first);
	assert.equal(pool.trusted(first), true);
	writeFileSync(join(first.configDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 60_000 } }));
	assert.equal(pool.trusted(first), false);
	writeFileSync(join(first.configDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 3600_000 } }));
	assert.equal(pool.trusted(first), true);
	pool.withMod(first, Date.now() - 10 * 60_000 - 1);
	assert.equal(pool.trusted(first), false);
	pool.withoutMod(first);
	assert.deepEqual(logs.map((line) => line.split(";")[0]), [
		"account first: Claude Code does not run the remote context mod",
		"account first: Claude Code runs the remote context mod again",
		"account first: Claude Code does not run the remote context mod",
	]);
});

test("quota detection excludes overage successes and unclassified API throttles", () => {
	const event = (info) => ({ type: "rate_limit_event", rate_limit_info: info });
	assert.equal(quotaInfo(event({ status: "rejected", isUsingOverage: true })), null);
	assert.equal(quotaInfo(event({ status: "allowed_warning" })), null);
	assert.equal(quotaInfo({ type: "system", subtype: "api_retry", error_status: 429 }, []), null);
	assert.deepEqual(quotaInfo(event({ status: "rejected", rateLimitType: "five_hour" })), { status: "rejected", rateLimitType: "five_hour" });
});
