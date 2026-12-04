// Bridge configuration: ~/.pi/agent/bridge.json, then a trusted project's
// .pi/bridge.json, then environment variables (highest).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface EngineConfig {
	enabled: boolean;
	/** Explicit CLI path; empty means look it up on PATH. */
	executable?: string;
}

/** `delegate_neon`: hands implementation work to agy's Gemini model. */
export interface NeonConfig {
	enabled: boolean;
	/** Pi/agy catalog id, e.g. `gemini-4-neon`. */
	model: string;
	/** Thinking level when the call names none. */
	effort: Effort;
	/** Wall-clock limit per delegation in minutes; none by default. */
	timeoutMin?: number;
	/** Let Neon search the web and read URLs. */
	web: boolean;
}

export interface BridgeConfig {
	claude: EngineConfig & { fastMode: boolean };
	agy: EngineConfig;
	neon: NeonConfig;
	/** Overrides Pi's thinking level for every request. */
	forceEffort?: Effort;
	/** Per-model override; keys are bare ids, `bridge/<id>` or `*`. Beats forceEffort. */
	modelEffortOverrides: Record<string, Effort>;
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
		claude: { enabled: true, fastMode: false },
		agy: { enabled: true },
		neon: { enabled: true, model: "gemini-4-neon", effort: "high", web: false },
		modelEffortOverrides: {},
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
	for (const engine of ["claude", "agy"] as const) {
		const e = r[engine];
		if (!e || typeof e !== "object") continue;
		if (typeof e.enabled === "boolean") out[engine].enabled = e.enabled;
		if (typeof e.executable === "string") out[engine].executable = e.executable.trim() || undefined;
	}
	const n = r.neon;
	if (n && typeof n === "object") {
		if (typeof n.enabled === "boolean") out.neon.enabled = n.enabled;
		if (typeof n.model === "string" && n.model.trim()) out.neon.model = n.model.trim();
		if (isEffort(n.effort)) out.neon.effort = n.effort;
		if (n.timeoutMin === null) delete out.neon.timeoutMin;
		else if (typeof n.timeoutMin === "number" && n.timeoutMin > 0) out.neon.timeoutMin = n.timeoutMin;
		if (typeof n.web === "boolean") out.neon.web = n.web;
	}
	if (typeof r.claude?.fastMode === "boolean") out.claude.fastMode = r.claude.fastMode;
	if (r.forceEffort === null || r.forceEffort === "none") delete out.forceEffort;
	else if (isEffort(r.forceEffort)) out.forceEffort = r.forceEffort;
	if (r.modelEffortOverrides && typeof r.modelEffortOverrides === "object") {
		for (const [k, v] of Object.entries(r.modelEffortOverrides)) if (isEffort(v)) out.modelEffortOverrides[k] = v;
	}
	if (typeof r.debug === "boolean") out.debug = r.debug;
	return out;
}

export function applyEnv(base: BridgeConfig, env: NodeJS.ProcessEnv): BridgeConfig {
	const out = structuredClone(base);
	const claude = truthy(env.BRIDGE_CLAUDE_ENABLED);
	if (claude !== undefined) out.claude.enabled = claude;
	const agy = truthy(env.BRIDGE_AGY_ENABLED);
	if (agy !== undefined) out.agy.enabled = agy;
	if (env.BRIDGE_CLAUDE_EXECUTABLE?.trim()) out.claude.executable = env.BRIDGE_CLAUDE_EXECUTABLE.trim();
	if (env.BRIDGE_AGY_EXECUTABLE?.trim()) out.agy.executable = env.BRIDGE_AGY_EXECUTABLE.trim();
	const neon = truthy(env.BRIDGE_NEON_ENABLED);
	if (neon !== undefined) out.neon.enabled = neon;
	const web = truthy(env.BRIDGE_NEON_WEB);
	if (web !== undefined) out.neon.web = web;
	const fast = truthy(env.BRIDGE_CLAUDE_FAST_MODE);
	if (fast !== undefined) out.claude.fastMode = fast;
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
	let config = mergeConfig(defaultConfig(), readJson(join(piAgentDir(env), "bridge.json"), sources));
	if (opts.projectTrusted && opts.cwd) config = mergeConfig(config, readJson(join(opts.cwd, ".pi", "bridge.json"), sources));
	return { config: applyEnv(config, env), sources };
}

/** Effort for a request: per-model override, then forceEffort, then Pi's level. */
export function resolveEffort(config: BridgeConfig, modelId: string, piLevel: string | undefined): string | undefined {
	const o = config.modelEffortOverrides;
	return o[modelId] ?? o[`bridge/${modelId}`] ?? o["*"] ?? config.forceEffort ?? piLevel;
}
