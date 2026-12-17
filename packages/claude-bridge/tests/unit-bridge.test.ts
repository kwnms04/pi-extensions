import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findOnPath, resolveExecutable } from "../src/cli.ts";
import { debug, setDebug } from "../src/debug.ts";
import registerExtension, { ClaudeBridge, SESSION_ENTRY } from "../src/index.ts";

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	return Promise.resolve()
		.then(() => fn(dir))
		.finally(() => rmSync(dir, { recursive: true, force: true }));
}

function withAgentDir<T>(agentDir: string, fn: () => T | Promise<T>): Promise<T> {
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			setDebug(false);
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
		});
}

test("loadConfig redacts config.env values in debug log while preserving runtime config", async () => {
	await withTempDir("bridge-debug-", async (dir) => {
		writeFileSync(
			join(dir, "claude-bridge.json"),
			JSON.stringify({
				debug: true,
				env: {
					ANTHROPIC_API_KEY: "sk-ant-super-secret",
					HTTPS_PROXY: "http://user:pass@proxy:8080",
					REMOVED_VAR: "",
				},
			}),
		);
		await withAgentDir(dir, () => {
			const pi = { registerProvider() {} } as unknown as ExtensionAPI;
			const bridge = new ClaudeBridge(pi);
			bridge.loadConfig();

			assert.equal(bridge.config.env.ANTHROPIC_API_KEY, "sk-ant-super-secret");
			assert.equal(bridge.config.env.REMOVED_VAR, "");

			const log = readFileSync(join(dir, "claude-bridge", "debug.log"), "utf8");
			assert.doesNotMatch(log, /sk-ant-super-secret/);
			assert.doesNotMatch(log, /user:pass/);
			assert.match(log, /"ANTHROPIC_API_KEY":"\[redacted\]"/);
			assert.match(log, /"HTTPS_PROXY":"\[redacted\]"/);
			assert.match(log, /"REMOVED_VAR":""/);
		});
	});
});

test("setDebug and debug swallow mkdirSync failures on unwritable agent dir", async () => {
	await withTempDir("bridge-unwritable-", async (dir) => {
		const blockingFile = join(dir, "not-a-dir");
		writeFileSync(blockingFile, "block");
		await withAgentDir(blockingFile, () => {
			assert.doesNotThrow(() => setDebug(true));
			assert.doesNotThrow(() => debug("should not throw", { ok: true }));
		});
	});
});

test("resolveExecutable and findOnPath skip directories and accept executable files and symlinks", async () => {
	await withTempDir("bridge-cli-", (dir) => {
		const dirFirst = join(dir, "first");
		const dirSecond = join(dir, "second");
		mkdirSync(dirFirst);
		mkdirSync(dirSecond);

		// A directory named `claude` earlier on PATH has X_OK on POSIX and must be skipped.
		const fakeDir = join(dirFirst, "claude");
		mkdirSync(fakeDir, { mode: 0o755 });

		// A non-executable file must also be skipped.
		const nonExec = join(dirFirst, "nonexec");
		writeFileSync(nonExec, "#!/bin/sh\n", { mode: 0o644 });

		// Real executable file later on PATH.
		const realBin = join(dirSecond, "claude");
		writeFileSync(realBin, "#!/bin/sh\n", { mode: 0o755 });
		chmodSync(realBin, 0o755);

		// Symlink to executable file.
		const symlinkBin = join(dirSecond, "claude-link");
		symlinkSync(realBin, symlinkBin);

		const env = { PATH: `${dirFirst}${delimiter}${dirSecond}` };
		assert.equal(findOnPath(["claude"], env), realBin);
		assert.equal(resolveExecutable(undefined, ["claude"], env), realBin);
		assert.equal(resolveExecutable("claude", ["claude"], env), realBin);
		assert.equal(resolveExecutable(fakeDir, ["claude"], env), undefined);
		assert.equal(resolveExecutable(nonExec, ["claude"], env), undefined);
		assert.equal(resolveExecutable(symlinkBin, ["claude"], env), symlinkBin);
	});
});

test("session_tree handler restores the target branch's Claude session", async () => {
	await withTempDir("bridge-tree-", async (dir) => {
		writeFileSync(join(dir, "claude-bridge.json"), JSON.stringify({ debug: true, enabled: false }));
		await withAgentDir(dir, async () => {
			const handlers = new Map<string, (event: any, ctx: ExtensionContext) => Promise<void> | void>();
			const pi = {
				registerProvider() {},
				registerCommand() {},
				appendEntry() {},
				on(name: string, fn: (event: any, ctx: ExtensionContext) => Promise<void> | void) {
					handlers.set(name, fn);
				},
			} as unknown as ExtensionAPI;

			await registerExtension(pi);
			const onStart = handlers.get("session_start");
			const onTree = handlers.get("session_tree");
			assert.ok(onStart, "expected session_start handler");
			assert.ok(onTree, "expected session_tree handler");

			const makeCtx = (sessionId: string, branch: unknown[]) =>
				({
					cwd: dir,
					isProjectTrusted: () => false,
					modelRegistry: undefined,
					sessionManager: {
						getSessionId: () => sessionId,
						getBranch: () => branch,
					},
				}) as unknown as ExtensionContext;

			const branchA = [
				{
					type: "custom",
					customType: SESSION_ENTRY,
					data: { piSessionId: "pi-1", claude: { sessionId: "claude-a", cursor: 2, fingerprint: "a", assistantIds: [], toolCallIds: [] } },
				},
			];
			const branchB = [
				{
					type: "custom",
					customType: SESSION_ENTRY,
					data: { piSessionId: "pi-1", claude: { sessionId: "claude-b", cursor: 4, fingerprint: "b", assistantIds: [], toolCallIds: [] } },
				},
			];

			await onStart({ reason: "startup" }, makeCtx("pi-1", branchA));
			await onTree({ type: "session_tree", oldLeafId: "leaf-a", newLeafId: "leaf-b" }, makeCtx("pi-1", branchB));
			await onTree({ type: "session_tree", oldLeafId: "leaf-b", newLeafId: null }, makeCtx("pi-1", []));

			const restoreLines = readFileSync(join(dir, "claude-bridge", "debug.log"), "utf8")
				.trim()
				.split("\n")
				.filter((l) => l.includes(" restore "))
				.map((l) => JSON.parse(l.slice(l.indexOf("{"))));

			assert.deepEqual(restoreLines, [
				{ id: "pi-1", claude: "claude-a" },
				{ id: "pi-1", claude: "claude-b" },
				{ id: "pi-1" },
			]);
		});
	});
});
