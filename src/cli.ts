// Locating the claude / agy executables and checking that they look usable.
// Never reads credential contents: login presence is existence-only.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export function findOnPath(names: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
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

export function resolveExecutable(explicit: string | undefined, names: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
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

/**
 * Whether Claude Code has some credential source. Mirrors pi-claude-bridge:
 * env tokens, cloud-provider switches, a credentials file or apiKeyHelper,
 * and on macOS the login keychain (not inspectable without a prompt).
 */
export function hasClaudeCredentials(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
	for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) if (env[key]?.trim()) return true;
	for (const key of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
		if (["1", "true"].includes(env[key]?.trim().toLowerCase() ?? "")) return true;
	}
	const dir = env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
	if (existsSync(join(dir, ".credentials.json"))) return true;
	try {
		const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
		if (typeof settings?.apiKeyHelper === "string" && settings.apiKeyHelper.trim()) return true;
	} catch {}
	return platform === "darwin";
}

export function runVersion(executable: string, timeoutMs = 10_000): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(executable, ["--version"], { timeout: timeoutMs, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } }, (err, stdout) => {
			resolve(err ? undefined : stdout.trim().split("\n")[0]);
		});
	});
}

export interface ClaudeAuthStatus {
	loggedIn: boolean;
	authMethod?: string;
}

/** `claude auth status` prints JSON. Only the non-identifying fields are kept. */
export function claudeAuthStatus(executable: string, timeoutMs = 15_000): Promise<ClaudeAuthStatus | undefined> {
	return new Promise((resolve) => {
		execFile(executable, ["auth", "status"], { timeout: timeoutMs }, (_err, stdout) => {
			try {
				const parsed = JSON.parse(stdout);
				resolve({ loggedIn: parsed.loggedIn === true, authMethod: typeof parsed.authMethod === "string" ? parsed.authMethod : undefined });
			} catch {
				resolve(undefined);
			}
		});
	});
}
