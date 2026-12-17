// Opt-in debug log (BRIDGE_DEBUG=1 or "debug": true). Nothing is written otherwise.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { piAgentDir } from "./config.ts";

let enabled = false;
let path = "";

export function setDebug(on: boolean): void {
	enabled = on;
	path = "";
}

export function debug(...parts: unknown[]): void {
	if (!enabled) return;
	try {
		if (!path) {
			const dir = join(piAgentDir(), "claude-bridge");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			path = join(dir, "debug.log");
		}
		const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
		appendFileSync(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
	} catch {}
}
