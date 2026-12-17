// Locating the agy executable and querying its version.
import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

function isExecutableFile(candidate: string): boolean {
	try {
		if (!statSync(candidate).isFile()) return false;
		accessSync(candidate, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function findOnPath(names: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = join(dir, name);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return undefined;
}

export function resolveExecutable(explicit: string | undefined, names: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (explicit) {
		if (!isAbsolute(explicit)) return findOnPath([explicit], env);
		return isExecutableFile(explicit) ? explicit : undefined;
	}
	return findOnPath(names, env);
}

export function runVersion(executable: string, timeoutMs = 10_000): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(executable, ["--version"], { timeout: timeoutMs, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } }, (err, stdout) => {
			resolve(err ? undefined : stdout.trim().split("\n")[0]);
		});
	});
}
