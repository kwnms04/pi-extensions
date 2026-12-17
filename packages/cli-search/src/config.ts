// cli-search configuration: ~/.pi/agent/cli-search.json, then a trusted
// project's .pi/cli-search.json, then environment variables (highest).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CLAUDE_MODEL = "haiku";
export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-low";
export const DEFAULT_TIMEOUT_SEC = 60;

export interface CliSearchConfig {
	enabled: boolean;
	/** Explicit claude CLI path; empty means look it up on PATH. */
	claudeExecutable?: string;
	/** Explicit agy CLI path; empty means look it up on PATH. */
	agyExecutable?: string;
	/** Model passed to `claude --model`; empty/null uses claude's default. */
	claudeModel?: string;
	/** Model passed to `agy --model`; empty/null uses agy's default. */
	agyModel?: string;
	/** Default per-search wall-clock timeout in seconds. */
	timeoutSec: number;
	debug: boolean;
}

export interface ConfigSource {
	path: string;
	error?: string;
}

export function piAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

export function defaultConfig(): CliSearchConfig {
	return {
		enabled: true,
		claudeModel: DEFAULT_CLAUDE_MODEL,
		agyModel: DEFAULT_AGY_MODEL,
		timeoutSec: DEFAULT_TIMEOUT_SEC,
		debug: false,
	};
}

function truthy(v: string | undefined): boolean | undefined {
	if (v === undefined) return undefined;
	const s = v.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(s)) return true;
	if (["0", "false", "no", "off"].includes(s)) return false;
	return undefined;
}

function positiveFinite(v: unknown): number | undefined {
	if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
	return undefined;
}

/** Merge one parsed file into `base`. Unknown keys and wrong types are ignored. */
export function mergeConfig(base: CliSearchConfig, raw: unknown): CliSearchConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	const r = raw as Record<string, unknown>;
	const out: CliSearchConfig = structuredClone(base);
	if (typeof r.enabled === "boolean") out.enabled = r.enabled;
	if (typeof r.claudeExecutable === "string") out.claudeExecutable = r.claudeExecutable.trim() || undefined;
	if (typeof r.agyExecutable === "string") out.agyExecutable = r.agyExecutable.trim() || undefined;
	if (r.claudeModel === null) delete out.claudeModel;
	else if (typeof r.claudeModel === "string") out.claudeModel = r.claudeModel.trim() || undefined;
	if (r.agyModel === null) delete out.agyModel;
	else if (typeof r.agyModel === "string") out.agyModel = r.agyModel.trim() || undefined;
	const timeoutSec = positiveFinite(r.timeoutSec);
	if (timeoutSec !== undefined) out.timeoutSec = timeoutSec;
	if (typeof r.debug === "boolean") out.debug = r.debug;
	return out;
}

export function applyEnv(base: CliSearchConfig, env: NodeJS.ProcessEnv): CliSearchConfig {
	const out = structuredClone(base);
	const enabled = truthy(env.CLI_SEARCH_ENABLED);
	if (enabled !== undefined) out.enabled = enabled;
	if (env.CLI_SEARCH_CLAUDE_EXECUTABLE?.trim()) out.claudeExecutable = env.CLI_SEARCH_CLAUDE_EXECUTABLE.trim();
	if (env.CLI_SEARCH_AGY_EXECUTABLE?.trim()) out.agyExecutable = env.CLI_SEARCH_AGY_EXECUTABLE.trim();
	if (env.CLI_SEARCH_CLAUDE_MODEL !== undefined) out.claudeModel = env.CLI_SEARCH_CLAUDE_MODEL.trim() || undefined;
	if (env.CLI_SEARCH_AGY_MODEL !== undefined) out.agyModel = env.CLI_SEARCH_AGY_MODEL.trim() || undefined;
	if (env.CLI_SEARCH_TIMEOUT_SEC !== undefined) {
		const n = Number(env.CLI_SEARCH_TIMEOUT_SEC.trim());
		if (Number.isFinite(n) && n > 0) out.timeoutSec = n;
	}
	const debug = truthy(env.CLI_SEARCH_DEBUG);
	if (debug !== undefined) out.debug = debug;
	return out;
}

function readJson(path: string, sources: ConfigSource[]): unknown {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		sources.push({ path });
		return parsed;
	} catch (err) {
		sources.push({ path, error: err instanceof Error ? err.message : String(err) });
		return undefined;
	}
}

export function loadConfig(opts: { cwd?: string; projectTrusted?: boolean; env?: NodeJS.ProcessEnv } = {}): {
	config: CliSearchConfig;
	sources: ConfigSource[];
} {
	const env = opts.env ?? process.env;
	const sources: ConfigSource[] = [];
	let config = mergeConfig(defaultConfig(), readJson(join(piAgentDir(env), "cli-search.json"), sources));
	if (opts.projectTrusted && opts.cwd) {
		config = mergeConfig(config, readJson(join(opts.cwd, ".pi", "cli-search.json"), sources));
	}
	return { config: applyEnv(config, env), sources };
}
