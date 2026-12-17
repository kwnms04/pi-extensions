// Locating CLI executables on PATH. Never reads credential files or secret env values.
import { accessSync, constants } from "node:fs";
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
