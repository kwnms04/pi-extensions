import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { NeonExtension } from "delegate-neon/engine";
import registerNeon from "../../delegate-neon/src/index.ts";
import registerSubagent from "../src/index.ts";

const SHARED_NEON_KEY = Symbol.for("pi-extension.delegate-neon.shared");

function makeScript(dir: string, name: string, body: string): string {
	const file = join(dir, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
	return file;
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
	const prev = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries(vars)) {
		prev.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			for (const [k, v] of prev.entries()) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		});
}

test("/subagents refresh re-enables subagent after /neon refresh deactivated it, while preserving manual exclusion", async () => {
	const root = mkdtempSync(join(tmpdir(), "subagent-sync-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const agy = makeScript(
		root,
		"agy",
		'if [ "$1" = "--version" ]; then echo "1.0.0"; else printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"; fi',
	);

	const store = globalThis as Record<symbol, NeonExtension | undefined>;
	const prevShared = store[SHARED_NEON_KEY];
	store[SHARED_NEON_KEY] = undefined;

	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, NEON_ENABLED: undefined, NEON_AGY_EXECUTABLE: undefined }, async () => {
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			let activeTools = ["read", "subagent"];
			const registeredTools: { name: string; exposure?: string }[] = [{ name: "read" }];
			const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
			const sessionStartHandlers: Array<(ev: any, ctx: any) => void> = [];

			const piMock = {
				on: (event: string, fn: any) => {
					if (event === "session_start") sessionStartHandlers.push(fn);
				},
				registerTool: (def: any) => {
					registeredTools.push({ name: def.name, exposure: def.exposure });
				},
				registerCommand: (name: string, def: any) => {
					commands.set(name, def.handler);
				},
				getActiveTools: () => [...activeTools],
				getAllTools: () => [...registeredTools],
				setActiveTools: (next: string[]) => {
					activeTools = [...next];
				},
			};

			await registerNeon(piMock as any);
			await registerSubagent(piMock as any);
			await store[SHARED_NEON_KEY]?.refreshAgy();

			const gitDiffTool = registeredTools.find((t) => t.name === "git_diff");
			assert.equal(gitDiffTool?.exposure, "deferred");

			const notifications: string[] = [];
			const ctx = {
				cwd: root,
				isProjectTrusted: () => false,
				ui: { notify: (msg: string) => notifications.push(msg) },
			};
			const neonCmd = commands.get("neon")!;
			const subagentsCmd = commands.get("subagents")!;

			// /neon refresh disables neon and deactivates subagent tool.
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: false, executable: agy }));
			await neonCmd("refresh", ctx);
			assert.deepEqual(activeTools, ["read"]);

			// Re-enable neon, then run /subagents refresh -> must re-enable subagent even though delegate-neon disabled it.
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			await subagentsCmd("refresh", ctx);
			assert.deepEqual(activeTools, ["read", "subagent"]);

			// User manually excludes subagent while neon stays enabled -> /subagents refresh preserves exclusion.
			activeTools = ["read"];
			await subagentsCmd("refresh", ctx);
			assert.deepEqual(activeTools, ["read"]);

			// session_start with neon disabled deactivates subagent; subsequent /subagents refresh re-enables it.
			activeTools = ["read", "subagent"];
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: false, executable: agy }));
			for (const fn of sessionStartHandlers) fn({}, ctx);
			assert.deepEqual(activeTools, ["read"]);

			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			await subagentsCmd("refresh", ctx);
			assert.deepEqual(activeTools, ["read", "subagent"]);

			// Status notification includes formatted agent metadata (access, effort, model).
			mkdirSync(join(agentDir, "agents"), { recursive: true });
			writeFileSync(
				join(agentDir, "agents", "reviewer.md"),
				"---\nname: reviewer\ndescription: Code reviewer\ntools: read, grep\neffort: high\nmodel: gemini-4-neon\n---\nReview carefully.\n",
			);
			notifications.length = 0;
			await subagentsCmd("", ctx);
			const status = notifications.at(-1) ?? "";
			assert.match(status, /neon \[builtin\] \(mode: write\)/);
			assert.match(status, /reviewer \[user\] \(tools: read, grep, effort: high, model: gemini-4-neon\) — Code reviewer/);
		});
	} finally {
		store[SHARED_NEON_KEY] = prevShared;
	}
});
