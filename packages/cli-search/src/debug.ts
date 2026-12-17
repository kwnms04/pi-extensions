// Opt-in debug log (CLI_SEARCH_DEBUG=1 or "debug": true). Nothing is written otherwise.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { piAgentDir } from "./config.ts";

let enabled = false;
let logPath = "";

export function setDebug(on: boolean): void {
	enabled = on;
	if (on && !logPath) {
		const dir = join(piAgentDir(), "cli-search");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		logPath = join(dir, "debug.log");
	}
}

export function debug(...parts: unknown[]): void {
	if (!enabled) return;
	const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
	try {
		appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
	} catch {}
}
