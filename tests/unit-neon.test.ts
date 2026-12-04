import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAgyModels } from "../src/agy-models.ts";
import { defaultConfig, mergeConfig } from "../src/config.ts";
import { ensureWorkerAgent, workerAgentMarkdown } from "../src/neon/agent-file.ts";
import { type DelegateDeps, type DelegateParams, delegate, formatResult } from "../src/neon/delegate.ts";

const FIX = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");
const FAKE = join(FIX, "fake-agy.mjs");
const MODELS = parseAgyModels("gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-medium\tGemini 4 Neon (Medium)\ngemini-4-neon-low\tGemini 4 Neon (Low)\n");

function setup(opts: { mode?: string; fixture?: string; config?: unknown; cwd?: string; killGraceMs?: number } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "neon-"));
	process.env.FAKE_AGY_OUT = join(dir, "call.json");
	process.env.FAKE_AGY_MODE = opts.mode ?? "replay";
	process.env.FAKE_AGY_FIXTURE = join(FIX, opts.fixture ?? "agy-write-run.jsonl");
	const config = mergeConfig(defaultConfig(), opts.config);
	const deps: DelegateDeps = { config: () => config, executable: () => FAKE, models: async () => MODELS, cwd: () => opts.cwd ?? dir, configDir: join(dir, "agy-config"), killGraceMs: opts.killGraceMs };
	const call = () => JSON.parse(readFileSync(process.env.FAKE_AGY_OUT!, "utf8")) as { args: string[]; cwd: string; pwd: string };
	return { dir, deps, call };
}
const arg = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const run = (deps: DelegateDeps, p: Partial<DelegateParams> = {}, signal?: AbortSignal, onProgress?: (t: string) => void) => delegate(deps, { task: "do it", ...p }, signal, onProgress);

test("result carries report, files, commands, thread, tokens", async () => {
	const { deps } = setup();
	const r = await run(deps);
	assert.equal(r.isError, false);
	assert.equal(r.details.status, "completed");
	assert.equal(r.details.thread, "233f1414-b1b8-4443-bb27-d415b43a8cf2");
	assert.deepEqual(r.details.files, ["/private/tmp/neon-probe/hello.txt"]);
	assert.deepEqual(r.details.commands, [{ command: "ls", ok: true }]);
	assert.deepEqual(r.details.usage, { input: 11179, output: 245, cacheRead: 2209 });
	assert.match(r.text, /Created \[hello\.txt\]/);
	assert.match(r.text, /thread: 233f1414/);
	assert.match(r.text, /\[ok\] ls/);
});

test("a resumed run reports only its own usage and passes --conversation", async () => {
	const { deps, call } = setup({ fixture: "agy-resume-run.jsonl" });
	const r = await run(deps, { thread: "233f1414-b1b8-4443-bb27-d415b43a8cf2" });
	assert.equal(arg(call().args, "--conversation"), "233f1414-b1b8-4443-bb27-d415b43a8cf2");
	assert.equal(r.details.usage.input, 4586); // 15765 cumulative after, 11179 before
	assert.deepEqual(r.details.files, ["/private/tmp/neon-probe/hello.txt"]);
});

test("no thread means a fresh conversation", async () => {
	const { deps, call } = setup();
	await run(deps);
	assert.ok(!call().args.includes("--conversation"));
});

test("arguments: worker agent, model by effort, settings, real-path work folder", async () => {
	const real = mkdtempSync(join(tmpdir(), "neon-real-"));
	const link = join(mkdtempSync(join(tmpdir(), "neon-link-")), "link");
	symlinkSync(real, link);
	const { deps, call } = setup({ cwd: link });
	await run(deps, { effort: "low", task: "-x leading dash" });
	const c = call();
	assert.equal(arg(c.args, "--agent"), "pi-neon-worker");
	assert.equal(arg(c.args, "--model"), "Gemini 4 Neon (Low)");
	assert.ok(c.args.includes("--output-format") && c.args.includes("--disable-slash-commands"));
	assert.ok(!c.args.includes("--dangerously-skip-permissions"));
	assert.ok(c.args.includes("--print=-x leading dash"));
	assert.equal(c.pwd, realpathSync(real));
	assert.equal(c.cwd, realpathSync(real));
});

test("effort defaults to the config and snaps to the nearest level", async () => {
	const a = setup();
	await run(a.deps);
	assert.equal(arg(a.call().args, "--model"), "Gemini 4 Neon (High)");
	const b = setup();
	await run(b.deps, { effort: "xhigh" });
	assert.equal(arg(b.call().args, "--model"), "Gemini 4 Neon (High)");
	const c = setup({ config: { neon: { effort: "low" } } });
	await run(c.deps);
	assert.equal(arg(c.call().args, "--model"), "Gemini 4 Neon (Low)");
});

test("permissions follow the mode; write is the default", async () => {
	const w = setup();
	await run(w.deps);
	const wp = JSON.parse(arg(w.call().args, "--settings")).permissions;
	assert.ok(wp.allow.includes("command(*)"));
	assert.equal(wp.deny, undefined);
	const r = setup();
	await run(r.deps, { mode: "read" });
	const rp = JSON.parse(arg(r.call().args, "--settings")).permissions;
	assert.deepEqual(rp.deny, ["write_file(*)", "command(*)"]);
	assert.ok(!rp.allow.includes("command(*)"));
});

test("progress shows recent tool steps and elapsed time, never output text", async () => {
	const { deps } = setup();
	const seen: string[] = [];
	await run(deps, {}, undefined, (t) => seen.push(t));
	const last = seen.at(-1)!;
	assert.match(last, /Neon working… \d+s/);
	assert.match(last, /write_file \/private\/tmp\/neon-probe\/hello\.txt/);
	assert.match(last, /run_command ls/);
	assert.ok(!seen.some((t) => t.includes("Created [hel")));
});

test("long reports are cut at about 20k characters and say so", () => {
	const text = formatResult({ status: "completed", thread: "t", files: [], commands: [], denied: [], usage: { input: 1, output: 1, cacheRead: 0 }, elapsedMs: 1000, report: "x".repeat(50_000) });
	assert.ok(text.length <= 20_000);
	assert.match(text, /\[report truncated\]/);
	assert.match(text, /thread: t/);
});

test("abort sends SIGTERM and returns what was done plus the thread", async () => {
	const { deps } = setup({ mode: "hang" });
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 600);
	const r = await run(deps, {}, ac.signal);
	assert.equal(r.details.status, "aborted");
	assert.equal(r.isError, false);
	assert.equal(r.details.thread, "thread-1");
	assert.deepEqual(r.details.files, ["/w/a.txt"]);
	assert.match(r.text, /status: aborted/);
});

test("an agy that ignores SIGTERM is killed after the grace period", async () => {
	const { deps } = setup({ mode: "stubborn", killGraceMs: 300 });
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 600);
	const t0 = Date.now();
	const r = await run(deps, {}, ac.signal);
	assert.equal(r.details.status, "aborted");
	assert.ok(Date.now() - t0 < 5000);
});

test("the time limit stops the run", async () => {
	const { deps } = setup({ mode: "hang", config: { neon: { timeoutMin: 0.01 } } });
	const r = await run(deps);
	assert.equal(r.details.status, "aborted");
	assert.match(r.details.cause!, /time limit/);
});

test("an agy failure is an error with the cause line", async () => {
	const { deps } = setup({ mode: "fail" });
	const r = await run(deps);
	assert.equal(r.isError, true);
	assert.equal(r.details.status, "error");
	assert.match(r.text, /429/);
});

test("unavailable setups explain themselves", async () => {
	const off = setup({ config: { neon: { enabled: false } } });
	assert.equal((await run(off.deps)).isError, true);
	const noModel = setup({ config: { neon: { model: "gemini-9" } } });
	assert.match((await run(noModel.deps)).text, /does not offer gemini-9/);
	const noExe = setup();
	assert.match((await run({ ...noExe.deps, executable: () => undefined })).text, /not found/);
});

test("the worker agent has coding tools only, no sub-agents, and is not rewritten", () => {
	const md = workerAgentMarkdown(false);
	assert.match(md, /agents: \[\]/);
	assert.match(md, /tools: \[view_file.*run_command/);
	assert.ok(!md.includes("search_web") && !md.includes("excludeDefaultComponents"));
	assert.match(workerAgentMarkdown(true), /search_web, read_url_content/);
	const dir = mkdtempSync(join(tmpdir(), "neon-agents-"));
	mkdirSync(dir, { recursive: true });
	assert.equal(ensureWorkerAgent(false, dir), "pi-neon-worker");
	assert.equal(ensureWorkerAgent(true, dir), "pi-neon-worker-web");
	assert.equal(readFileSync(join(dir, "agents", "pi-neon-worker", "agent.md"), "utf8"), md);
});
