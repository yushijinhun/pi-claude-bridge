// User-facing extension config. Loaded once at extension registration from
// the global agent dir (getAgentDir(), e.g. ~/.pi/agent/claude-bridge.json).
// There is no project config: a cloned repo could otherwise point the bridge at
// its own Claude Code executable or turn on metered billing. A missing or
// unparseable file is ignored (error to console.error, empty object returned)
// so the extension always starts.

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

export interface Config {
	/** Removed: AskClaude is its own package. Read only to warn whoever still has it enabled. */
	askClaude?: { enabled?: boolean };
	/** Low-level Claude Agent SDK plumbing. Most users won't need these. */
	provider?: {
		strictMcpConfig?: boolean;
		autoMemoryEnabled?: boolean;
		// Set to false to keep Claude Code from reading ~/.claude/settings.json on provider
		// turns: no hooks, plugins, env or apiKeyHelper from it. Default true. Subscription
		// (OAuth) logins are unaffected; Bedrock/Vertex users need the file's env/apiKeyHelper.
		userSettings?: boolean;
		// Stops Claude Code from running the hooks in ~/.claude/settings.json and its plugins
		// inside bridge turns, for setups where a pi extension runs those hooks instead.
		disableAllHooks?: boolean;
		pathToClaudeCodeExecutable?: string;
		// Subscription plan tier. Setting to "max" enables Opus 4.6 at 1M context;
		// newer models get 1M on every plan.
		plan?: "pro" | "max";
		// Set to true to opt into metered 1M context usage ("extra usage" in
		// Anthropic billing). Enables Sonnet 4.6 [1m] on every plan and Opus 4.6
		// [1m] on Pro.
		longContextExtraUsage?: boolean;
		// Model ids (e.g. "claude-future-9") whose declared 1M context Claude Code
		// does not actually serve; pins them to the bare id at 200K.
		forceTwoHundredK?: string[];
	};
}

function tryParseJson(path: string): Partial<Config> {
	if (!existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch (e) {
		console.error(`claude-bridge: failed to parse ${path}: ${e}`);
		return {};
	}
}

export function claudeCodeSettings(provider: Config["provider"] = {}): { autoMemoryEnabled: boolean; disableAllHooks?: true } {
	return { autoMemoryEnabled: provider.autoMemoryEnabled ?? false, ...(provider.disableAllHooks === true ? { disableAllHooks: true as const } : {}) };
}

/** Claude Code setting sources the provider query loads. Only the user's own settings, and
 *  only unless `provider.userSettings` is false. Project settings are never loaded. */
export function settingSources(provider: Config["provider"] = {}): "user"[] {
	return provider.userSettings === false ? [] : ["user"];
}

export function globalConfigPath(): string {
	return join(getAgentDir(), "claude-bridge.json");
}

/** Whether the config still asks for `provider.systemPromptPreset`. That setting put
 *  Claude Code's own system prompt in front of pi's; the bridge no longer has it, and
 *  its off values (false, null) ask for what the bridge now always does. */
export function asksForPreset(config: Config): boolean {
	const preset = (config.provider as { systemPromptPreset?: unknown } | undefined)?.systemPromptPreset;
	return preset !== undefined && preset !== null && preset !== false;
}

export function loadConfig(): Config {
	const global = tryParseJson(globalConfigPath());
	return { askClaude: global.askClaude, provider: { ...global.provider } };
}
