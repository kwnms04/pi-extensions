// Locating CLI executables on PATH and reading agy MCP server names (keys only).
// Never reads credential files or secret env values.
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export function findOnPath(names: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = join(dir, name);
			try {
				accessSync(candidate, constants.X_OK);
				return candidate;
			} catch {}
		}
	}
	return undefined;
}

export function resolveExecutable(
	explicit: string | undefined,
	names: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	if (explicit) {
		if (!isAbsolute(explicit)) return findOnPath([explicit], env);
		try {
			accessSync(explicit, constants.X_OK);
			return explicit;
		} catch {
			return undefined;
		}
	}
	return findOnPath(names, env);
}

export function agyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.NEON_AGY_CONFIG_DIR?.trim() || join(homedir(), ".gemini", "config");
}

/**
 * Read only the server names declared under `mcpServers` in agy's `mcp_config.json`
 * so `agy_search` can deny every configured MCP server via per-run `--settings`.
 * Never inspects server args/env or modifies the file.
 */
export function listAgyMcpServers(configDir = agyConfigDir()): string[] {
	const file = join(configDir, "mcp_config.json");
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		const servers = (parsed as Record<string, unknown>).mcpServers;
		if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
		return Object.keys(servers).filter((k) => k.trim().length > 0);
	} catch {
		return [];
	}
}
