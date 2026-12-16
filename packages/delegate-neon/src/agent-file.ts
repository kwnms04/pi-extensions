// agy integration files for delegate-neon:
// - ~/.gemini/config/agents/pi-neon-worker/agent.md (isolated worker, no agy tools/customizations)
// - ~/.gemini/config/mcp_config.json (`pi-neon` stdio MCP shim entry)
// Only written when the user explicitly runs `/neon install` (or cleaned up via `/neon uninstall`).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKER_AGENT = "pi-neon-worker";
export const LEGACY_WORKER_AGENT_WEB = "pi-neon-worker-web";
export const MCP_SERVER_NAME = "pi-neon";
export const MCP_TIMEOUT_SECONDS = 86_400;

export function agyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.NEON_AGY_CONFIG_DIR?.trim() || join(homedir(), ".gemini", "config");
}

export function mcpConfigPath(configDir = agyConfigDir()): string {
	return join(configDir, "mcp_config.json");
}

export function workerAgentPath(configDir = agyConfigDir()): string {
	return join(configDir, "agents", WORKER_AGENT, "agent.md");
}

/** Locate the standalone `mcp-shim.mjs` (falling back to bundled `mcp-shim.js` if present). */
export function resolveShimPath(fromUrl: string = import.meta.url): string {
	const here = dirname(fileURLToPath(fromUrl));
	for (const candidate of [
		join(here, "mcp-shim.mjs"),
		join(here, "..", "src", "mcp-shim.mjs"),
		join(here, "mcp-shim.js"),
		join(here, "..", "bundle", "mcp-shim.js"),
	]) {
		if (existsSync(candidate)) return candidate;
	}
	return join(here, "mcp-shim.mjs");
}

/**
 * Isolated agy worker definition:
 * - Empty body preserves agy's own default system prompt (no Pi prompt / 429 avoidance).
 * - `tools: []` and `agents: []` strip agy's built-in coding/web/browser/sub-agent/swarm tools.
 * - `inheritCustomizations: false`, `skills: []`, `rules: []` block user/workspace customizations.
 * - `inheritMcp: true` allows the `pi-neon` MCP shim; do NOT add `excludeDefaultComponents` (it strips MCP too).
 */
export function workerAgentMarkdown(): string {
	return [
		"---",
		`name: ${WORKER_AGENT}`,
		'description: "delegate-neon: isolated Pi-tool worker for delegate_neon"',
		"mainAgent: true",
		"subagent: false",
		"model: inherit",
		"inheritCustomizations: false",
		"inheritMcp: true",
		"agents: []",
		"skills: []",
		"rules: []",
		"tools: []",
		"---",
		"",
	].join("\n");
}

export function writeAtomic(file: string, text: string, mode = 0o600): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, text, { mode });
	renameSync(tmp, file);
}

interface ParsedMcpConfig {
	ok: true;
	exists: boolean;
	root: Record<string, unknown>;
	servers: Record<string, Record<string, unknown>>;
}

interface ParsedMcpConfigError {
	ok: false;
	error: string;
}

function readMcpConfig(file: string): ParsedMcpConfig | ParsedMcpConfigError {
	if (!existsSync(file)) return { ok: true, exists: false, root: { mcpServers: {} }, servers: {} };
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		return { ok: false, error: `Failed to read ${file}: ${err instanceof Error ? err.message : String(err)}` };
	}
	if (!raw.trim()) return { ok: true, exists: true, root: { mcpServers: {} }, servers: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return { ok: false, error: `Invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}` };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, error: `Expected a JSON object in ${file}` };
	}
	const root = parsed as Record<string, unknown>;
	if (root.mcpServers !== undefined && (!root.mcpServers || typeof root.mcpServers !== "object" || Array.isArray(root.mcpServers))) {
		return { ok: false, error: `Expected "mcpServers" to be an object in ${file}` };
	}
	const servers = { ...((root.mcpServers as Record<string, Record<string, unknown>> | undefined) ?? {}) };
	return { ok: true, exists: true, root, servers };
}

export interface AgyInstallInspection {
	configDir: string;
	mcpPath: string;
	agentPath: string;
	shimPath: string;
	shimExists: boolean;
	mcpInstalled: boolean;
	mcpEntryPresent: boolean;
	mcpError?: string;
	agentInstalled: boolean;
	otherMcpServers: string[];
	ready: boolean;
}

export function inspectNeonAgy(opts: { configDir?: string; shimPath?: string } = {}): AgyInstallInspection {
	const configDir = opts.configDir ?? agyConfigDir();
	const mcpPath = mcpConfigPath(configDir);
	const agentPath = workerAgentPath(configDir);
	const shimPath = opts.shimPath ?? resolveShimPath();
	const shimExists = existsSync(shimPath);

	let agentInstalled = false;
	try {
		agentInstalled = existsSync(agentPath) && readFileSync(agentPath, "utf8") === workerAgentMarkdown();
	} catch {}

	const parsed = readMcpConfig(mcpPath);
	if (!parsed.ok) {
		return {
			configDir,
			mcpPath,
			agentPath,
			shimPath,
			shimExists,
			mcpInstalled: false,
			mcpEntryPresent: false,
			mcpError: parsed.error,
			agentInstalled,
			otherMcpServers: [],
			ready: false,
		};
	}

	const entry = parsed.servers[MCP_SERVER_NAME];
	const mcpEntryPresent = !!entry;
	const args = Array.isArray(entry?.args) ? entry.args : [];
	const mcpInstalled =
		shimExists &&
		typeof entry?.command === "string" &&
		entry.command.length > 0 &&
		args.length === 1 &&
		args[0] === shimPath;
	const otherMcpServers = Object.keys(parsed.servers).filter((k) => k !== MCP_SERVER_NAME);

	return {
		configDir,
		mcpPath,
		agentPath,
		shimPath,
		shimExists,
		mcpInstalled,
		mcpEntryPresent,
		agentInstalled,
		otherMcpServers,
		ready: mcpInstalled && agentInstalled,
	};
}

export interface InstallResult {
	ok: boolean;
	mcpPath: string;
	agentPath: string;
	shimPath: string;
	error?: string;
}

/** Explicitly install or update the `pi-neon` MCP entry and worker agent definition. */
export function installNeonAgy(opts: { configDir?: string; shimPath?: string; nodePath?: string } = {}): InstallResult {
	const configDir = opts.configDir ?? agyConfigDir();
	const mcpPath = mcpConfigPath(configDir);
	const agentPath = workerAgentPath(configDir);
	const shimPath = opts.shimPath ?? resolveShimPath();
	const nodePath = opts.nodePath ?? process.execPath;

	if (!existsSync(shimPath)) {
		return { ok: false, mcpPath, agentPath, shimPath, error: `MCP shim not found at ${shimPath}` };
	}

	const parsed = readMcpConfig(mcpPath);
	if (!parsed.ok) {
		return { ok: false, mcpPath, agentPath, shimPath, error: parsed.error };
	}

	const nextMcp = {
		...parsed.root,
		mcpServers: {
			...parsed.servers,
			[MCP_SERVER_NAME]: {
				command: nodePath,
				args: [shimPath],
				timeoutSeconds: MCP_TIMEOUT_SECONDS,
			},
		},
	};
	writeAtomic(mcpPath, `${JSON.stringify(nextMcp, null, 2)}\n`);

	const agentText = workerAgentMarkdown();
	let needsAgent = true;
	try {
		if (existsSync(agentPath) && readFileSync(agentPath, "utf8") === agentText) needsAgent = false;
	} catch {}
	if (needsAgent) writeAtomic(agentPath, agentText);

	rmSync(join(configDir, "agents", LEGACY_WORKER_AGENT_WEB), { recursive: true, force: true });
	return { ok: true, mcpPath, agentPath, shimPath };
}

export interface UninstallResult {
	ok: boolean;
	mcpPath: string;
	removedMcp: boolean;
	removedAgent: boolean;
	error?: string;
}

/** Remove the `pi-neon` MCP entry and worker agent directory from agy's config. */
export function uninstallNeonAgy(opts: { configDir?: string } = {}): UninstallResult {
	const configDir = opts.configDir ?? agyConfigDir();
	const mcpPath = mcpConfigPath(configDir);

	let removedMcp = false;
	const parsed = readMcpConfig(mcpPath);
	if (!parsed.ok) {
		return { ok: false, mcpPath, removedMcp: false, removedAgent: false, error: parsed.error };
	}
	if (parsed.exists && MCP_SERVER_NAME in parsed.servers) {
		delete parsed.servers[MCP_SERVER_NAME];
		const nextMcp = { ...parsed.root, mcpServers: parsed.servers };
		writeAtomic(mcpPath, `${JSON.stringify(nextMcp, null, 2)}\n`);
		removedMcp = true;
	}

	const agentDir = join(configDir, "agents", WORKER_AGENT);
	const legacyDir = join(configDir, "agents", LEGACY_WORKER_AGENT_WEB);
	const removedAgent = existsSync(agentDir) || existsSync(legacyDir);
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(legacyDir, { recursive: true, force: true });

	return { ok: true, mcpPath, removedMcp, removedAgent };
}
