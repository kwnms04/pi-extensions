import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { inspectNeonAgy, installNeonAgy, resolveShimPath } from "../src/agent-file.ts";
import { findOnPath, resolveExecutable } from "../src/cli.ts";
import registerNeon, { NeonExtension } from "../src/index.ts";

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

test("findOnPath and resolveExecutable reject directories and accept executable files/symlinks", () => {
	const root = mkdtempSync(join(tmpdir(), "neon-cli-"));
	const dir1 = join(root, "bin1");
	const dir2 = join(root, "bin2");
	mkdirSync(join(dir1, "agy"), { recursive: true }); // directory named "agy" with +x
	mkdirSync(dir2, { recursive: true });
	const dirLink = join(dir1, "agy-dir-link");
	symlinkSync(join(dir1, "agy"), dirLink);
	const nonExec = join(dir1, "agy-noexec");
	writeFileSync(nonExec, "#!/bin/sh\necho nope\n");
	chmodSync(nonExec, 0o644);
	const realExe = makeScript(dir2, "agy-real", "echo ok");
	const linkExe = join(dir2, "agy");
	symlinkSync(realExe, linkExe);

	const env = { PATH: `${dir1}${delimiter}${dir2}` };
	assert.equal(findOnPath(["agy"], env), linkExe);
	assert.equal(resolveExecutable(join(dir1, "agy"), ["agy"], env), undefined);
	assert.equal(resolveExecutable(dirLink, ["agy"], env), undefined);
	assert.equal(resolveExecutable(nonExec, ["agy"], env), undefined);
	assert.equal(resolveExecutable("agy-noexec", ["agy"], env), undefined);
	assert.equal(resolveExecutable(linkExe, ["agy"], env), linkExe);
	assert.equal(resolveExecutable("agy", ["agy"], env), linkExe);
});

test("resolveShimPath locates src/mcp-shim.mjs without bundle fallbacks", () => {
	const root = mkdtempSync(join(tmpdir(), "neon-shim-"));
	const srcDir = join(root, "src");
	const testsDir = join(root, "tests");
	const bundleDir = join(root, "bundle");
	mkdirSync(srcDir, { recursive: true });
	mkdirSync(testsDir, { recursive: true });
	mkdirSync(bundleDir, { recursive: true });
	writeFileSync(join(bundleDir, "mcp-shim.js"), "// stale bundle\n");
	writeFileSync(join(srcDir, "mcp-shim.js"), "// stale js\n");

	const fromSrc = pathToFileURL(join(srcDir, "agent-file.ts")).href;
	const fromTests = pathToFileURL(join(testsDir, "unit.test.ts")).href;
	assert.equal(resolveShimPath(fromSrc), join(srcDir, "mcp-shim.mjs"));
	assert.equal(resolveShimPath(fromTests), join(testsDir, "mcp-shim.mjs"));

	const realShim = join(srcDir, "mcp-shim.mjs");
	writeFileSync(realShim, "// standalone shim\n");
	assert.equal(resolveShimPath(fromSrc), realShim);
	assert.equal(resolveShimPath(fromTests), realShim);
});

test("inspectNeonAgy requires the saved node binary to exist as an executable file", () => {
	const dir = mkdtempSync(join(tmpdir(), "neon-node-"));
	const configDir = join(dir, "config");
	const shimPath = join(dir, "mcp-shim.js");
	writeFileSync(shimPath, "// shim\n");

	assert.equal(installNeonAgy({ configDir, shimPath, nodePath: join(dir, "missing-node") }).ok, true);
	const missing = inspectNeonAgy({ configDir, shimPath });
	assert.equal(missing.mcpInstalled, false);
	assert.equal(missing.ready, false);

	const dirNode = join(dir, "node-dir");
	mkdirSync(dirNode);
	assert.equal(installNeonAgy({ configDir, shimPath, nodePath: dirNode }).ok, true);
	assert.equal(inspectNeonAgy({ configDir, shimPath }).ready, false);

	assert.equal(installNeonAgy({ configDir, shimPath, nodePath: process.execPath }).ok, true);
	assert.equal(inspectNeonAgy({ configDir, shimPath }).ready, true);
});

test("NeonExtension invalidates agy model cache on executable change and sign-out", async () => {
	const root = mkdtempSync(join(tmpdir(), "neon-cache-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const agy1 = makeScript(root, "agy1", 'printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"');
	const agy2 = makeScript(root, "agy2", 'printf "gemini-4-carbon-high\\tGemini 4 Carbon (High)\\n"');
	const agySignedOut = makeScript(root, "agy-out", 'echo "Please sign in first" >&2; exit 1');

	await withEnv({ PI_CODING_AGENT_DIR: agentDir, NEON_ENABLED: undefined, NEON_AGY_EXECUTABLE: undefined }, async () => {
		const neon = new NeonExtension();
		const modelIds = () => neon.agyAvailable?.map((m) => m.id);

		// Fetch with agy1 -> cached on disk and in memory.
		writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ executable: agy1 }));
		neon.loadConfig();
		await neon.refreshAgy();
		assert.deepEqual(modelIds(), ["gemini-4-neon"]);
		assert.equal(existsSync(neon.cachePath), true);

		// Fresh instance with a different exe ignores agy1's disk cache.
		writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ executable: agy2 }));
		const fresh = new NeonExtension();
		fresh.loadConfig();
		assert.equal(fresh.agyAvailable, undefined);
		assert.equal(fresh.agyStatus.state, "unknown");

		// Runtime exe change clears in-memory models and disk cache.
		neon.loadConfig();
		assert.equal(neon.agyAvailable, undefined);
		assert.equal(neon.agyStatus.state, "unknown");
		assert.equal(existsSync(neon.cachePath), false);

		await neon.refreshAgy();
		assert.deepEqual(modelIds(), ["gemini-4-carbon"]);
		assert.equal(existsSync(neon.cachePath), true);

		// Sign-out clears in-memory models and deletes disk cache.
		writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ executable: agySignedOut }));
		neon.loadConfig();
		// Pre-seed cache for agySignedOut to verify sign-out removes both memory and disk cache.
		writeFileSync(neon.cachePath, JSON.stringify({ fetchedAt: Date.now(), models: [{ id: "stale", levels: { high: "Stale" } }], executable: agySignedOut }));
		neon.loadConfig();
		assert.deepEqual(modelIds(), ["stale"]);
		await neon.refreshAgy();
		assert.equal(neon.agyStatus.state, "signed-out");
		assert.equal(neon.agyAvailable, undefined);
		assert.equal(existsSync(neon.cachePath), false);
	});
});

test("/neon refresh resyncs subagent tool active state", async () => {
	const root = mkdtempSync(join(tmpdir(), "neon-refresh-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const agy = makeScript(root, "agy", 'if [ "$1" = "--version" ]; then echo "1.0.0"; else printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"; fi');

	const store = globalThis as Record<symbol, NeonExtension | undefined>;
	const prevShared = store[SHARED_NEON_KEY];
	store[SHARED_NEON_KEY] = undefined;

	try {
		await withEnv({ PI_CODING_AGENT_DIR: agentDir, NEON_ENABLED: undefined, NEON_AGY_EXECUTABLE: undefined }, async () => {
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			let activeTools = ["read", "subagent"];
			let registeredTools = [{ name: "read" }, { name: "subagent" }];
			let neonHandler: ((args: string, ctx: any) => Promise<void>) | undefined;

			const piMock = {
				on: () => {},
				registerCommand: (name: string, def: any) => {
					if (name === "neon") neonHandler = def.handler;
				},
				getActiveTools: () => [...activeTools],
				getAllTools: () => [...registeredTools],
				setActiveTools: (next: string[]) => {
					activeTools = [...next];
				},
			};
			await registerNeon(piMock as any);
			await store[SHARED_NEON_KEY]?.refreshAgy();
			assert.ok(neonHandler);

			const ctx = { cwd: root, isProjectTrusted: () => false, ui: { notify: () => {} } };

			// Disable neon -> /neon refresh deactivates subagent.
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: false, executable: agy }));
			await neonHandler!("refresh", ctx);
			assert.deepEqual(activeTools, ["read"]);

			// Re-enable neon -> /neon refresh re-activates subagent.
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			await neonHandler!("refresh", ctx);
			assert.deepEqual(activeTools, ["read", "subagent"]);

			// User manually excludes subagent while neon stays enabled -> /neon refresh leaves it inactive.
			activeTools = ["read"];
			await neonHandler!("refresh", ctx);
			assert.deepEqual(activeTools, ["read"]);

			// When subagent tool is not registered at all -> /neon refresh does not add it.
			registeredTools = [{ name: "read" }];
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: false, executable: agy }));
			await neonHandler!("refresh", ctx);
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			await neonHandler!("refresh", ctx);
			assert.deepEqual(activeTools, ["read"]);
		});
	} finally {
		store[SHARED_NEON_KEY] = prevShared;
	}
});
