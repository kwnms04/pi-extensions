// delegate-neon configuration: ~/.pi/agent/neon.json, then a trusted
// project's .pi/neon.json, then environment variables (highest).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface NeonConfig {
	enabled: boolean;
	/** Explicit agy CLI path; empty means look it up on PATH. */
	executable?: string;
	/** Pi/agy catalog id, e.g. `gemini-4-neon`. */
	model: string;
	/** Thinking level when the call names none. */
	effort: Effort;
	/** Wall-clock limit per delegation in minutes; none by default. */
	timeoutMin?: number;
	debug: boolean;
}

export interface ConfigSource {
	path: string;
	error?: string;
}

export function piAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

export function defaultConfig(): NeonConfig {
	return {
		enabled: true,
		model: "gemini-4-neon",
		effort: "high",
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
export function mergeConfig(base: NeonConfig, raw: unknown): NeonConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	const r = raw as Record<string, any>;
	const out: NeonConfig = structuredClone(base);
	if (typeof r.enabled === "boolean") out.enabled = r.enabled;
	if (typeof r.executable === "string") out.executable = r.executable.trim() || undefined;
	if (typeof r.model === "string" && r.model.trim()) out.model = r.model.trim();
	if (isEffort(r.effort)) out.effort = r.effort;
	if (r.timeoutMin === null) delete out.timeoutMin;
	else if (typeof r.timeoutMin === "number" && r.timeoutMin > 0) out.timeoutMin = r.timeoutMin;
	if (typeof r.debug === "boolean") out.debug = r.debug;
	return out;
}

export function applyEnv(base: NeonConfig, env: NodeJS.ProcessEnv): NeonConfig {
	const out = structuredClone(base);
	const enabled = truthy(env.NEON_ENABLED);
	if (enabled !== undefined) out.enabled = enabled;
	if (env.NEON_AGY_EXECUTABLE?.trim()) out.executable = env.NEON_AGY_EXECUTABLE.trim();
	if (env.NEON_MODEL?.trim()) out.model = env.NEON_MODEL.trim();
	if (isEffort(env.NEON_EFFORT)) out.effort = env.NEON_EFFORT;
	const debug = truthy(env.NEON_DEBUG);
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
	config: NeonConfig;
	sources: ConfigSource[];
} {
	const env = opts.env ?? process.env;
	const sources: ConfigSource[] = [];
	let config = mergeConfig(defaultConfig(), readJson(join(piAgentDir(env), "neon.json"), sources));
	if (opts.projectTrusted && opts.cwd) config = mergeConfig(config, readJson(join(opts.cwd, ".pi", "neon.json"), sources));
	return { config: applyEnv(config, env), sources };
}
