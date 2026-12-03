// `agy models` discovery. Output is one `<slug>\t<display name>` per line,
// e.g. `gemini-4-neon-high\tGemini 4 Neon (High)`. The slug minus its effort
// suffix is the Pi catalog id (`gemini-4-neon`); `--model` takes the display name.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];

export interface AgyModel {
	/** Pi catalog id, e.g. `gemini-4-neon`. */
	id: string;
	/** Effort level → display name passed to `agy --model`. */
	levels: Partial<Record<AgyEffort, string>>;
}

const SUFFIX = new RegExp(`^(.+)-(${AGY_EFFORTS.join("|")})$`);

export function parseAgyModels(stdout: string): AgyModel[] {
	const byId = new Map<string, AgyModel>();
	for (const line of stdout.split("\n")) {
		const [slug, name] = line.split("\t").map((s) => s?.trim());
		if (!slug || !name) continue;
		const m = SUFFIX.exec(slug);
		if (!m) continue; // single-level entries (orchestrators) are not exposed
		const [, id, level] = m;
		const entry = byId.get(id) ?? { id, levels: {} };
		entry.levels[level as AgyEffort] = name;
		byId.set(id, entry);
	}
	return [...byId.values()];
}

/** Display name for `level`, falling back to the nearest supported level. */
export function agyModelName(model: AgyModel, level: string | undefined): string | undefined {
	const order = AGY_EFFORTS as readonly string[];
	const want = order.indexOf(level ?? "medium");
	const available = order.filter((l) => model.levels[l as AgyEffort]);
	if (!available.length) return undefined;
	if (want < 0) return model.levels[available[0] as AgyEffort];
	const best = available.reduce((a, b) => (Math.abs(order.indexOf(b) - want) < Math.abs(order.indexOf(a) - want) ? b : a));
	return model.levels[best as AgyEffort];
}

export type AgyModelsResult =
	| { ok: true; models: AgyModel[] }
	| { ok: false; signedOut: boolean; error: string };

export function fetchAgyModels(executable: string, timeoutMs = 30_000): Promise<AgyModelsResult> {
	return new Promise((resolve) => {
		execFile(executable, ["models"], { timeout: timeoutMs, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } }, (err, stdout, stderr) => {
			const text = `${stdout}\n${stderr}`;
			if (err) {
				resolve({ ok: false, signedOut: /sign in/i.test(text), error: (stderr || err.message).trim() });
				return;
			}
			resolve({ ok: true, models: parseAgyModels(stdout) });
		});
	});
}

export interface AgyModelsCache {
	fetchedAt: number;
	models: AgyModel[];
}

export function readAgyModelsCache(path: string): AgyModelsCache | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (Array.isArray(parsed?.models) && typeof parsed.fetchedAt === "number") return parsed;
	} catch {}
	return undefined;
}

export function writeAgyModelsCache(path: string, cache: AgyModelsCache): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
	renameSync(tmp, path);
}
