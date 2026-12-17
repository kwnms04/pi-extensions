import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	inspectNeonAgy,
	installNeonAgy,
	LEGACY_WORKER_AGENT_WEB,
	MCP_SERVER_NAME,
	uninstallNeonAgy,
	workerAgentMarkdown,
} from "../src/agent-file.ts";
import { parseAgyModels } from "../src/agy-models.ts";
import { defaultConfig, mergeConfig } from "../src/config.ts";
import { type DelegateDeps, type DelegateParams, delegate, formatResult } from "../src/delegate.ts";
import { filterToolsForMode, startMcpBridge, type ToolHost } from "../src/mcp-bridge.ts";

const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIX = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");
const FAKE = join(FIX, "fake-agy.mjs");
const SHIM_MJS = join(PKG_ROOT, "src", "mcp-shim.mjs");
const MODELS = parseAgyModels(
	"gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-medium\tGemini 4 Neon (Medium)\ngemini-4-neon-low\tGemini 4 Neon (Low)\n",
);

function fakeHost(): { host: ToolHost; calls: { name: string; args: unknown }[] } {
	const calls: { name: string; args: unknown }[] = [];
	const tools = [
		{ name: "read", description: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
		{ name: "grep", description: "grep", inputSchema: { type: "object", properties: { pattern: { type: "string" } } } },
		{ name: "find", description: "find", inputSchema: { type: "object", properties: { pattern: { type: "string" } } } },
		{ name: "ls", description: "ls", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
		{ name: "write", description: "write", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
		{ name: "edit", description: "edit", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
		{ name: "bash", description: "bash", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
		{ name: "custom_ext", description: "ext", inputSchema: { type: "object", properties: {} } },
		{ name: "delegate_neon", description: "self", inputSchema: { type: "object", properties: {} } },
	];
	const host: ToolHost = {
		tools: () => tools,
		async execute(name, args) {
			calls.push({ name, args });
			return { content: [{ type: "text", text: `ok:${name}` }] };
		},
	};
	return { host, calls };
}

function setup(
	opts: {
		mode?: string;
		fixture?: string;
		config?: unknown;
		cwd?: string;
		killGraceMs?: number;
		install?: boolean;
		otherMcpServers?: Record<string, unknown>;
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "neon-"));
	const configDir = join(dir, "agy-config");
	const fakeShim = join(dir, "mcp-shim.js");
	writeFileSync(fakeShim, "// test shim placeholder\n");
	if (opts.otherMcpServers) {
		mkdirSync(configDir, { recursive: true });
		writeFileSync(join(configDir, "mcp_config.json"), JSON.stringify({ mcpServers: opts.otherMcpServers }, null, 2));
	}
	if (opts.install !== false) {
		const res = installNeonAgy({ configDir, shimPath: fakeShim });
		assert.equal(res.ok, true, res.error);
	}
	process.env.FAKE_AGY_OUT = join(dir, "call.json");
	process.env.FAKE_AGY_MODE = opts.mode ?? "replay";
	process.env.FAKE_AGY_FIXTURE = join(FIX, opts.fixture ?? "agy-write-run.jsonl");
	const config = mergeConfig(defaultConfig(), opts.config);
	const deps: DelegateDeps = {
		config: () => config,
		executable: () => FAKE,
		models: async () => MODELS,
		cwd: () => opts.cwd ?? dir,
		configDir,
		shimPath: fakeShim,
		killGraceMs: opts.killGraceMs,
	};
	const call = () =>
		JSON.parse(readFileSync(process.env.FAKE_AGY_OUT!, "utf8")) as { args: string[]; cwd: string; pwd: string; hasBridgeEnv: boolean };
	const { host, calls } = fakeHost();
	return { dir, configDir, fakeShim, deps, call, host, calls };
}

const arg = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const run = (deps: DelegateDeps, host: ToolHost, p: Partial<DelegateParams> = {}, signal?: AbortSignal, onProgress?: (t: string) => void) =>
	delegate(deps, { task: "do it", ...p }, host, signal, onProgress);

test("result carries report, Pi-bridged files/commands, thread, tokens", async () => {
	const { deps, host, calls, call } = setup();
	const r = await run(deps, host);
	assert.equal(r.isError, false);
	assert.equal(r.details.status, "completed");
	assert.equal(r.details.thread, "233f1414-b1b8-4443-bb27-d415b43a8cf2");
	assert.deepEqual(r.details.files, ["/private/tmp/neon-probe/hello.txt"]);
	assert.deepEqual(r.details.commands, [{ command: "ls", ok: true }]);
	assert.deepEqual(r.details.usage, { input: 11179, output: 245, cacheRead: 2209 });
	assert.equal(call().hasBridgeEnv, true);
	assert.deepEqual(calls.map((c) => c.name), ["write", "bash"]);
	assert.match(r.text, /Created \[hello\.txt\]/);
	assert.match(r.text, /thread: 233f1414/);
	assert.match(r.text, /\[ok\] ls/);
});

test("a resumed run reports only its own usage and passes --conversation", async () => {
	const { deps, host, call } = setup({ fixture: "agy-resume-run.jsonl" });
	const r = await run(deps, host, { thread: "233f1414-b1b8-4443-bb27-d415b43a8cf2" });
	assert.equal(arg(call().args, "--conversation"), "233f1414-b1b8-4443-bb27-d415b43a8cf2");
	assert.equal(r.details.usage.input, 4586);
	assert.deepEqual(r.details.files, ["/private/tmp/neon-probe/hello.txt"]);
});

test("no thread means a fresh conversation", async () => {
	const { deps, host, call } = setup();
	await run(deps, host);
	assert.ok(!call().args.includes("--conversation"));
});

test("arguments: isolated worker agent, model by effort, strict permissions denying built-ins and other MCPs, real-path cwd", async () => {
	const real = mkdtempSync(join(tmpdir(), "neon-real-"));
	const link = join(mkdtempSync(join(tmpdir(), "neon-link-")), "link");
	symlinkSync(real, link);
	const { deps, host, call } = setup({
		cwd: link,
		otherMcpServers: { github: { command: "gh-mcp" }, linear: { url: "https://example.com/mcp" } },
	});
	await run(deps, host, { effort: "low", task: "-x leading dash" });
	const c = call();
	assert.equal(arg(c.args, "--agent"), "pi-neon-worker");
	assert.equal(arg(c.args, "--model"), "Gemini 4 Neon (Low)");
	assert.ok(c.args.includes("--output-format") && c.args.includes("--disable-slash-commands"));
	assert.ok(!c.args.includes("--dangerously-skip-permissions"));
	assert.ok(c.args.includes("--print=-x leading dash"));
	assert.equal(c.pwd, realpathSync(real));
	assert.equal(c.cwd, realpathSync(real));
	const perms = JSON.parse(arg(c.args, "--settings")).permissions;
	assert.deepEqual(perms.allow, [`mcp(${MCP_SERVER_NAME}/*)`]);
	assert.ok(perms.deny.includes("read(*)"));
	assert.ok(perms.deny.includes("write_file(*)"));
	assert.ok(perms.deny.includes("command(*)"));
	assert.ok(perms.deny.includes("read_url(*)"));
	assert.ok(perms.deny.includes("mcp(github/*)"));
	assert.ok(perms.deny.includes("mcp(linear/*)"));
});

test("effort defaults to the config and snaps to the nearest level", async () => {
	const a = setup();
	await run(a.deps, a.host);
	assert.equal(arg(a.call().args, "--model"), "Gemini 4 Neon (High)");
	const b = setup();
	await run(b.deps, b.host, { effort: "xhigh" });
	assert.equal(arg(b.call().args, "--model"), "Gemini 4 Neon (High)");
	const c = setup({ config: { effort: "low" } });
	await run(c.deps, c.host);
	assert.equal(arg(c.call().args, "--model"), "Gemini 4 Neon (Low)");
});

test("read mode exposes only Pi default read tools and rejects write/bash calls", async () => {
	const { deps, host, calls } = setup();
	const r = await run(deps, host, { mode: "read" });
	assert.equal(calls.length, 0);
	assert.deepEqual(r.details.files, []);
	assert.deepEqual(r.details.commands, []);
	assert.ok(r.details.denied.includes("pi-neon/write"));
	assert.ok(r.details.denied.includes("pi-neon/bash"));

	const readNames = filterToolsForMode(host.tools(), "read").map((t) => t.name);
	assert.deepEqual(readNames, ["read", "grep", "find", "ls"]);
	const writeNames = filterToolsForMode(host.tools(), "write").map((t) => t.name);
	assert.ok(writeNames.includes("write") && writeNames.includes("custom_ext"));
	assert.ok(!writeNames.includes("delegate_neon"));
});

test("progress shows recent Pi tool steps and elapsed time, never output text", async () => {
	const { deps, host } = setup();
	const seen: string[] = [];
	await run(deps, host, {}, undefined, (t) => seen.push(t));
	const last = seen.at(-1)!;
	assert.match(last, /Neon working… \d+s/);
	assert.match(last, /write \/private\/tmp\/neon-probe\/hello\.txt/);
	assert.match(last, /bash ls/);
	assert.ok(!seen.some((t) => t.includes("Created [hel")));
});

test("long reports are cut at about 20k characters and say so", () => {
	const text = formatResult({
		status: "completed",
		thread: "t",
		files: [],
		commands: [],
		denied: [],
		usage: { input: 1, output: 1, cacheRead: 0 },
		elapsedMs: 1000,
		report: "x".repeat(60_000),
	});
	assert.ok(text.length <= 50_000);
	assert.match(text, /\[report truncated\]/);
	assert.match(text, /thread: t/);
});

test("abort sends SIGTERM and returns what was done plus the thread", async () => {
	const { deps, host } = setup({ mode: "hang" });
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 600);
	const r = await run(deps, host, {}, ac.signal);
	assert.equal(r.details.status, "aborted");
	assert.equal(r.isError, false);
	assert.equal(r.details.thread, "thread-1");
	assert.deepEqual(r.details.files, ["/w/a.txt"]);
	assert.match(r.text, /status: aborted/);
});

test("an agy that ignores SIGTERM is killed after the grace period", async () => {
	const { deps, host } = setup({ mode: "stubborn", killGraceMs: 300 });
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 600);
	const t0 = Date.now();
	const r = await run(deps, host, {}, ac.signal);
	assert.equal(r.details.status, "aborted");
	assert.ok(Date.now() - t0 < 5000);
});

test("the time limit stops the run", async () => {
	const { deps, host } = setup({ mode: "hang", config: { timeoutMin: 0.01 } });
	const r = await run(deps, host);
	assert.equal(r.details.status, "aborted");
	assert.match(r.details.cause!, /time limit/);
});

test("an agy failure is an error with the cause line", async () => {
	const { deps, host } = setup({ mode: "fail" });
	const r = await run(deps, host);
	assert.equal(r.isError, true);
	assert.equal(r.details.status, "error");
	assert.match(r.text, /429/);
});

test("isolation violations (non-Pi built-in or foreign MCP tool) fail the run", async () => {
	const b = setup({ mode: "violation-builtin" });
	const rb = await run(b.deps, b.host);
	assert.equal(rb.isError, true);
	assert.match(rb.details.cause ?? "", /disallowed non-Pi tool: write_file/);

	const m = setup({ mode: "violation-mcp" });
	const rm = await run(m.deps, m.host);
	assert.equal(rm.isError, true);
	assert.match(rm.details.cause ?? "", /foreign MCP server: other-mcp/);
});

test("direct mcp_<server>_<tool> calls: own server allowed, foreign server rejected", async () => {
	const ok = setup({ mode: "direct-pi-tool" });
	const r = await run(ok.deps, ok.host);
	assert.notEqual(r.isError, true);

	const bad = setup({ mode: "direct-foreign-tool" });
	const rb = await run(bad.deps, bad.host);
	assert.equal(rb.isError, true);
	assert.match(rb.details.cause ?? "", /disallowed non-Pi tool: mcp_other-mcp_bash/);
});

test("unavailable or uninstalled setups explain themselves", async () => {
	const off = setup({ config: { enabled: false } });
	assert.equal((await run(off.deps, off.host)).isError, true);

	const uninstalled = setup({ install: false });
	assert.match((await run(uninstalled.deps, uninstalled.host)).text, /\/neon install/);

	const noModel = setup({ config: { model: "gemini-9" } });
	assert.match((await run(noModel.deps, noModel.host)).text, /does not offer gemini-9/);

	const noExe = setup();
	assert.match((await run({ ...noExe.deps, executable: () => undefined }, noExe.host)).text, /not found/);
});

test("installNeonAgy and uninstallNeonAgy preserve other MCP servers and reject invalid JSON", () => {
	const dir = mkdtempSync(join(tmpdir(), "neon-install-"));
	const configDir = join(dir, "config");
	const shimPath = join(dir, "mcp-shim.js");
	writeFileSync(shimPath, "// shim\n");
	mkdirSync(join(configDir, "agents", LEGACY_WORKER_AGENT_WEB), { recursive: true });
	writeFileSync(join(configDir, "mcp_config.json"), JSON.stringify({ mcpServers: { existing: { command: "keep-me" } } }, null, 2));

	assert.equal(inspectNeonAgy({ configDir, shimPath }).ready, false);
	const inst = installNeonAgy({ configDir, shimPath });
	assert.equal(inst.ok, true);
	assert.equal(existsSync(join(configDir, "agents", LEGACY_WORKER_AGENT_WEB)), false);

	const inspected = inspectNeonAgy({ configDir, shimPath });
	assert.equal(inspected.ready, true);
	assert.deepEqual(inspected.otherMcpServers, ["existing"]);
	const md = workerAgentMarkdown();
	assert.match(md, /inheritCustomizations: false/);
	assert.match(md, /inheritMcp: true/);
	assert.match(md, /tools: \[\]/);
	assert.match(md, /agents: \[\]/);
	assert.match(md, /skills: \[\]/);
	assert.match(md, /rules: \[\]/);
	assert.ok(!md.includes("excludeDefaultComponents"));

	const uninst = uninstallNeonAgy({ configDir });
	assert.equal(uninst.ok, true);
	assert.equal(uninst.removedMcp, true);
	assert.equal(uninst.removedAgent, true);
	const remaining = JSON.parse(readFileSync(join(configDir, "mcp_config.json"), "utf8"));
	assert.deepEqual(remaining.mcpServers, { existing: { command: "keep-me" } });

	writeFileSync(join(configDir, "mcp_config.json"), "   \n");
	assert.equal(installNeonAgy({ configDir, shimPath }).ok, true);
	assert.equal(inspectNeonAgy({ configDir, shimPath }).ready, true);

	writeFileSync(join(configDir, "mcp_config.json"), "{ broken json");
	assert.equal(installNeonAgy({ configDir, shimPath }).ok, false);
	assert.equal(readFileSync(join(configDir, "mcp_config.json"), "utf8"), "{ broken json");
});

test("mcp-shim is inert without env vars and bridges list/call over Unix socket when active", async () => {
	async function rpcSession(env: Record<string, string | undefined>, requests: Record<string, unknown>[]) {
		const child = spawn(process.execPath, [SHIM_MJS], {
			env: { ...process.env, ...env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const rl = createInterface({ input: child.stdout! });
		const responses: any[] = [];
		const done = new Promise<void>((resolve) => {
			rl.on("line", (l) => {
				if (!l.trim()) return;
				responses.push(JSON.parse(l));
				if (responses.length === requests.length) resolve();
			});
		});
		for (const req of requests) child.stdin!.write(`${JSON.stringify(req)}\n`);
		await done;
		child.stdin!.end();
		child.kill("SIGTERM");
		return responses;
	}

	const inert = await rpcSession({ PI_NEON_SOCKET: "", PI_NEON_TOKEN: "" }, [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
		{ jsonrpc: "2.0", id: 2, method: "tools/list" },
		{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read", arguments: { path: "a.txt" } } },
	]);
	assert.deepEqual(inert[1].result.tools, []);
	assert.equal(inert[2].result.isError, true);

	const { host, calls } = fakeHost();
	const bridge = await startMcpBridge({ host, mode: "read", cwd: tmpdir() });
	try {
		const active = await rpcSession(bridge.env, [
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read", arguments: { path: "a.txt" } } },
			{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "write", arguments: { path: "a.txt", content: "x" } } },
		]);
		assert.deepEqual(
			active[0].result.tools.map((t: any) => t.name),
			["read", "grep", "find", "ls"],
		);
		assert.equal(active[1].result.content[0].text, "ok:read");
		assert.equal(active[2].result.isError, true);
		assert.deepEqual(calls, [{ name: "read", args: { path: "a.txt" } }]);
	} finally {
		await bridge.close();
	}
});

test("filterToolsForMode supports explicit allowlists and multiple excluded tools", () => {
	const { host } = fakeHost();
	const all = [...host.tools(), { name: "subagent", description: "sub", inputSchema: { type: "object", properties: {} } }];

	assert.deepEqual(
		filterToolsForMode(all, "read", ["delegate_neon", "subagent"], ["read", "bash", "subagent"]).map((t) => t.name),
		["read", "bash"],
	);
	assert.deepEqual(filterToolsForMode(all, "write", ["delegate_neon", "subagent"], []).map((t) => t.name), []);
	assert.equal(filterToolsForMode(all, "write", ["delegate_neon", "subagent"]).some((t) => t.name === "subagent"), false);
});

test("formatResult folds huge file/command lists so report stays within max budget", () => {
	const text = formatResult(
		{
			status: "completed",
			thread: "t",
			files: Array.from({ length: 40 }, (_, i) => `/very/long/project/path/src/module-${i}.ts`),
			commands: Array.from({ length: 40 }, (_, i) => ({ command: `npm test -- --grep suite-${i}`, ok: true })),
			denied: [],
			usage: { input: 10, output: 20, cacheRead: 0 },
			elapsedMs: 1000,
			report: "IMPORTANT CONCLUSION: all checks passed.",
		},
		1200,
	);
	assert.ok(text.length <= 1200, `length was ${text.length}`);
	assert.match(text, /IMPORTANT CONCLUSION: all checks passed\./);
	assert.match(text, /\(\+\d+ more\)/);
});

test("pre-aborted signal returns aborted without spawning agy", async () => {
	const { deps, host } = setup();
	const ac = new AbortController();
	ac.abort();
	const r = await run(deps, host, {}, ac.signal);
	assert.equal(r.details.status, "aborted");
	assert.equal(r.isError, false);
	assert.equal(existsSync(process.env.FAKE_AGY_OUT!), false);
});

test("abort mid-tool propagates abort signal to in-flight Pi tool and stops agy cleanly", async () => {
	const { deps, host: baseHost } = setup();
	const ac = new AbortController();
	let toolAborted = false;
	const host: ToolHost = {
		tools: () => baseHost.tools(),
		execute(_name, _args, signal) {
			return new Promise((resolve) => {
				const done = () => {
					toolAborted = !!signal?.aborted;
					resolve({ isError: true, content: [{ type: "text", text: "aborted" }] });
				};
				if (signal?.aborted) done();
				else signal?.addEventListener("abort", done, { once: true });
				ac.abort();
			});
		},
	};
	const r = await run(deps, host, {}, ac.signal);
	assert.equal(toolAborted, true);
	assert.equal(r.details.status, "aborted");
	assert.equal(r.isError, false);
	assert.match(r.details.cause ?? "", /aborted by the user/);
});

test("mcp-bridge rejects invalid tokens, catches host exceptions, preserves split UTF-8, and survives client disconnect", async () => {
	const largeKorean = "한글테스트문자열".repeat(12_000);
	const host: ToolHost = {
		tools: () => [
			{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
			{ name: "boom", description: "boom", inputSchema: { type: "object", properties: {} } },
		],
		async execute(name, args) {
			if (name === "boom") throw new Error("host exploded");
			return { content: [{ type: "text", text: (args as { text: string }).text }] };
		},
	};
	const bridge = await startMcpBridge({ host, mode: "write", cwd: tmpdir() });
	try {
		const sendRaw = (payload: Record<string, unknown>) =>
			new Promise<any>((resolve, reject) => {
				const sock = createConnection(bridge.socketPath);
				sock.setEncoding("utf8");
				let buf = "";
				sock.on("connect", () => sock.write(`${JSON.stringify(payload)}\n`));
				sock.on("data", (c: string) => {
					buf += c;
					const nl = buf.indexOf("\n");
					if (nl !== -1) {
						sock.destroy();
						resolve(JSON.parse(buf.slice(0, nl)));
					}
				});
				sock.on("error", reject);
			});

		const unauth = await sendRaw({ token: "wrong-token", type: "list" });
		assert.match(unauth.error ?? "", /Unauthorized/);

		const failed = await sendRaw({ token: bridge.token, type: "call", name: "boom", args: {} });
		assert.equal(failed.result.isError, true);
		assert.match(failed.result.content[0].text, /host exploded/);

		const utf8Res = await sendRaw({ token: bridge.token, type: "call", name: "echo", args: { text: largeKorean } });
		assert.equal(utf8Res.result.content[0].text, largeKorean);

		// Abrupt disconnect mid-write must not crash the server process.
		await new Promise<void>((resolve) => {
			const sock = createConnection(bridge.socketPath);
			sock.on("connect", () => {
				sock.write(`${JSON.stringify({ token: bridge.token, type: "call", name: "echo", args: { text: "x" } })}\n`);
				sock.destroy();
				resolve();
			});
		});
	} finally {
		await bridge.close();
	}
});
