// Locating the agy executable and querying its version.
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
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

export function runVersion(executable: string, timeoutMs = 10_000): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(executable, ["--version"], { timeout: timeoutMs, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } }, (err, stdout) => {
			resolve(err ? undefined : stdout.trim().split("\n")[0]);
		});
	});
}
