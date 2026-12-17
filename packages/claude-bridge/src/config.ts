// Claude Bridge configuration: ~/.pi/agent/claude-bridge.json, then a trusted
// project's .pi/claude-bridge.json, then environment variables (highest).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface BridgeConfig {
	enabled: boolean;
	/** Explicit claude CLI path; empty means look it up on PATH. */
	executable?: string;
	fastMode: boolean;
	/** Overrides Pi's thinking level for every request. */
	forceEffort?: Effort;
	/** Per-model override; keys are bare ids, `bridge/<id>` or `*`. Beats forceEffort. */
	modelEffortOverrides: Record<string, Effort>;
	/** Extra env vars for the child claude process; empty string removes the variable. */
	env: Record<string, string>;
	debug: boolean;
}

export interface ConfigSource {
	path: string;
	error?: string;
}

export function piAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

export function defaultConfig(): BridgeConfig {
	return {
		enabled: true,
		fastMode: false,
		modelEffortOverrides: {},
		env: {},
		debug: false,
	};
}

function isEffort(v: unknown): v is Effort {
	return typeof v === "string" && (EFFORTS as readonly string[]).includes(v);
}

function truthy(v: string | undefined): boolean | undefined {
	if (v === undefined) return undefined;
	const s = v.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(s)) return true;
	if (["0", "false", "no", "off"].includes(s)) return false;
	return undefined;
}

/** Merge one parsed file into `base`. Unknown keys and wrong types are ignored. */
export function mergeConfig(base: BridgeConfig, raw: unknown): BridgeConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	const r = raw as Record<string, any>;
	const out: BridgeConfig = structuredClone(base);
	if (typeof r.enabled === "boolean") out.enabled = r.enabled;
	if (typeof r.executable === "string") out.executable = r.executable.trim() || undefined;
	if (typeof r.fastMode === "boolean") out.fastMode = r.fastMode;
	if (r.forceEffort === null || r.forceEffort === "none") delete out.forceEffort;
	else if (isEffort(r.forceEffort)) out.forceEffort = r.forceEffort;
	if (r.modelEffortOverrides && typeof r.modelEffortOverrides === "object") {
		for (const [k, v] of Object.entries(r.modelEffortOverrides)) if (isEffort(v)) out.modelEffortOverrides[k] = v;
	}
	if (r.env && typeof r.env === "object" && !Array.isArray(r.env)) {
		for (const [k, v] of Object.entries(r.env)) if (typeof v === "string") out.env[k] = v;
	}
	if (typeof r.debug === "boolean") out.debug = r.debug;
	return out;
}

export function applyEnv(base: BridgeConfig, env: NodeJS.ProcessEnv): BridgeConfig {
	const out = structuredClone(base);
	const enabled = truthy(env.BRIDGE_CLAUDE_ENABLED);
	if (enabled !== undefined) out.enabled = enabled;
	if (env.BRIDGE_CLAUDE_EXECUTABLE?.trim()) out.executable = env.BRIDGE_CLAUDE_EXECUTABLE.trim();
	const fast = truthy(env.BRIDGE_CLAUDE_FAST_MODE);
	if (fast !== undefined) out.fastMode = fast;
	if (isEffort(env.BRIDGE_FORCE_EFFORT)) out.forceEffort = env.BRIDGE_FORCE_EFFORT;
	const debug = truthy(env.BRIDGE_DEBUG);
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
	config: BridgeConfig;
	sources: ConfigSource[];
} {
	const env = opts.env ?? process.env;
	const sources: ConfigSource[] = [];
	let config = mergeConfig(defaultConfig(), readJson(join(piAgentDir(env), "claude-bridge.json"), sources));
	if (opts.projectTrusted && opts.cwd) config = mergeConfig(config, readJson(join(opts.cwd, ".pi", "claude-bridge.json"), sources));
	return { config: applyEnv(config, env), sources };
}

/** Effort for a request: per-model override, then forceEffort, then Pi's level. */
export function resolveEffort(config: BridgeConfig, modelId: string, piLevel: string | undefined): string | undefined {
	const o = config.modelEffortOverrides;
	return o[modelId] ?? o[`bridge/${modelId}`] ?? o["*"] ?? config.forceEffort ?? piLevel;
}
