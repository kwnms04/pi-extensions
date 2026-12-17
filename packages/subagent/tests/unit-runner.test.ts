import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type DelegateDeps,
	type DelegateParams,
	type DelegateResult,
	defaultConfig,
	installNeonAgy,
	parseAgyModels,
	type ToolHost,
} from "delegate-neon/engine";
import type { AgentConfig } from "../src/agents.ts";
import { composeAgentTask, type DelegateFn, runSubagents } from "../src/runner.ts";

const MODELS = parseAgyModels(
	"gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-medium\tGemini 4 Neon (Medium)\ngemini-4-neon-low\tGemini 4 Neon (Low)\n",
);

const AGENTS: AgentConfig[] = [
	{
		name: "reviewer",
		description: "Code reviewer",
		tools: ["read", "grep", "find", "ls"],
		mode: "read",
		effort: "medium",
		systemPrompt: "Review carefully for bugs.",
		source: "project",
		filePath: "/p/.pi/agents/reviewer.md",
	},
	{
		name: "verifier",
		description: "Runs tests without editing files",
		tools: ["read", "bash", "subagent", "delegate_neon"],
		mode: "read",
		systemPrompt: "Run tests and report failures.",
		source: "user",
		filePath: "/u/agents/verifier.md",
	},
	{
		name: "implementer",
		description: "Writes code",
		mode: "write",
		effort: "high",
		systemPrompt: "Implement requested changes.",
		source: "project",
		filePath: "/p/.pi/agents/implementer.md",
	},
];

function stubDeps(): DelegateDeps {
	return {
		config: () => defaultConfig(),
		executable: () => "/fake/agy",
		models: async () => MODELS,
		cwd: () => tmpdir(),
	};
}

function stubHost(): ToolHost {
	return {
		tools: () => [
			{ name: "read", description: "read", inputSchema: { type: "object", properties: {} } },
			{ name: "grep", description: "grep", inputSchema: { type: "object", properties: {} } },
			{ name: "write", description: "write", inputSchema: { type: "object", properties: {} } },
			{ name: "bash", description: "bash", inputSchema: { type: "object", properties: {} } },
			{ name: "delegate_neon", description: "neon", inputSchema: { type: "object", properties: {} } },
			{ name: "subagent", description: "sub", inputSchema: { type: "object", properties: {} } },
		],
		async execute(name) {
			return { content: [{ type: "text", text: `ok:${name}` }] };
		},
	};
}

function okDelegation(label: string, report: string, extra: Partial<DelegateResult["details"]> = {}): DelegateResult {
	const details: DelegateResult["details"] = {
		status: "completed",
		thread: `th-${label}`,
		files: [],
		commands: [],
		denied: [],
		usage: { input: 100, output: 50, cacheRead: 20 },
		elapsedMs: 1200,
		report,
		...extra,
	};
	return { text: `--- ${label}'s report ---\n${report}`, isError: details.status === "error", details };
}

test("composeAgentTask wraps fresh tasks with role prompt and leaves resumed threads plain", () => {
	const fresh = composeAgentTask(AGENTS[0], "Audit auth.ts");
	assert.match(fresh, /^<role name="reviewer">\nReview carefully for bugs\.\n<\/role>\n\n<task>\nAudit auth\.ts\n<\/task>$/);
	assert.equal(composeAgentTask(AGENTS[0], "Now check login.ts", "th-1"), "Now check login.ts");
});

test("validates params and unknown agents before spawning anything", async () => {
	let called = 0;
	const spy: DelegateFn = async () => {
		called++;
		return okDelegation("x", "ok");
	};

	const both = await runSubagents({
		params: { agent: "reviewer", task: "a", tasks: [{ agent: "reviewer", task: "b", effort: "low" }] },
		agents: AGENTS,
		deps: stubDeps(),
		host: stubHost(),
		delegateFn: spy,
	});
	assert.equal(both.isError, true);

	const unknown = await runSubagents({
		params: { tasks: [{ agent: "reviewer", task: "a", effort: "low" }, { agent: "missing", task: "b", effort: "low" }] },
		agents: AGENTS,
		deps: stubDeps(),
		host: stubHost(),
		delegateFn: spy,
	});
	assert.equal(unknown.isError, true);
	assert.match(unknown.text, /Unknown agent "missing"/);
	assert.match(unknown.text, /reviewer/);
	assert.equal(called, 0);
});

test("single run passes per-agent allowlist, recursion excludes, effort, and label", async () => {
	let captured: DelegateParams | undefined;
	const spy: DelegateFn = async (_deps, params) => {
		captured = params;
		return okDelegation(params.label ?? "Neon", "Looks good");
	};

	const res = await runSubagents({
		params: { agent: "reviewer", task: "Inspect src/index.ts", effort: "medium" },
		agents: AGENTS,
		deps: stubDeps(),
		host: stubHost(),
		delegateFn: spy,
	});
	assert.equal(res.isError, false);
	assert.equal(res.details.mode, "single");
	assert.deepEqual(captured?.allowedTools, ["read", "grep", "find", "ls"]);
	assert.deepEqual(captured?.excludeTools, ["subagent", "subagent_stop", "delegate_neon", "bg_run", "bg_status", "bg_kill"]);
	assert.equal(captured?.effort, "medium");
	assert.equal(captured?.label, "reviewer");
	assert.match(captured?.task ?? "", /<role name="reviewer">/);
});

test("parallel run enforces concurrency limit, aggregates progress, and preserves partial results on error", async () => {
	let active = 0;
	let peak = 0;
	const updates: string[] = [];

	const spy: DelegateFn = async (_deps, params, _host, _signal, onProgress) => {
		active++;
		peak = Math.max(peak, active);
		onProgress?.(`${params.label} working… 0s\n  read src/a.ts`);
		await new Promise((r) => setTimeout(r, 30));
		active--;
		if (params.task.includes("FAIL")) {
			return okDelegation(params.label ?? "x", "boom", { status: "error", cause: "429 rate limit" });
		}
		return okDelegation(params.label ?? "x", `done ${params.label}`, { files: params.label === "implementer" ? ["/p/a.ts"] : [] });
	};

	const res = await runSubagents({
		params: {
			tasks: [
				{ agent: "reviewer", task: "Check A", effort: "low" },
				{ agent: "verifier", task: "FAIL test", effort: "low" },
				{ agent: "reviewer", task: "Check B", effort: "low" },
				{ agent: "implementer", task: "Write C", effort: "low" },
			],
		},
		agents: AGENTS,
		deps: stubDeps(),
		host: stubHost(),
		concurrency: 2,
		onProgress: (t) => updates.push(t),
		delegateFn: spy,
	});

	assert.equal(peak, 2);
	assert.equal(res.details.mode, "parallel");
	assert.equal(res.details.runs.length, 4);
	// Partial failure still returns all sibling reports without marking whole batch error
	assert.equal(res.isError, false);
	assert.match(res.text, /4 total: 3 completed, 1 failed/);
	assert.match(res.text, /all modified files \(1\): \/p\/a\.ts/);
	assert.match(res.text, /done reviewer/);
	assert.match(res.text, /429 rate limit/);
	assert.ok(updates.some((u) => u.includes("read src/a.ts")));
	assert.ok(updates.some((u) => u.includes("4/4 done")));
});

test("aborted signal skips queued parallel tasks cleanly", async () => {
	const ac = new AbortController();
	let started = 0;
	const spy: DelegateFn = async (_deps, params, _host, signal) => {
		started++;
		ac.abort();
		return okDelegation(params.label ?? "x", "", {
			status: signal?.aborted ? "aborted" : "completed",
			cause: "aborted",
		});
	};

	const res = await runSubagents({
		params: {
			tasks: [
				{ agent: "reviewer", task: "One", effort: "low" },
				{ agent: "reviewer", task: "Two", effort: "low" },
			],
		},
		agents: AGENTS,
		deps: stubDeps(),
		host: stubHost(),
		concurrency: 1,
		signal: ac.signal,
		delegateFn: spy,
	});

	assert.equal(started, 1);
	assert.equal(res.details.runs[1].delegation.status, "aborted");
	assert.equal(res.details.runs[1].delegation.cause, "aborted before start");
});

test("parallel run omits child onProgress when caller passes none and coalesces unchanged-step ticks", async () => {
	const receivedCallbacks: boolean[] = [];
	const spyNoProgress: DelegateFn = async (_deps, params, _host, _signal, onProgress) => {
		receivedCallbacks.push(onProgress !== undefined);
		return okDelegation(params.label ?? "x", "ok");
	};

	await runSubagents({
		params: {
			tasks: [
				{ agent: "reviewer", task: "A", effort: "low" },
				{ agent: "verifier", task: "B", effort: "low" },
			],
		},
		agents: AGENTS,
		deps: stubDeps(),
		host: stubHost(),
		delegateFn: spyNoProgress,
	});
	assert.deepEqual(receivedCallbacks, [false, false]);

	const updates: string[] = [];
	const spyTicks: DelegateFn = async (_deps, params, _host, _signal, onProgress) => {
		// Repeated identical-step ticks within <950ms should be coalesced; new steps emit immediately.
		onProgress?.(`${params.label} working… 0s\n  read a.ts`);
		onProgress?.(`${params.label} working… 0s\n  read a.ts`);
		onProgress?.(`${params.label} working… 0s\n  read a.ts`);
		onProgress?.(`${params.label} working… 0s\n  grep foo`);
		return okDelegation(params.label ?? "x", "ok");
	};

	await runSubagents({
		params: {
			tasks: [
				{ agent: "reviewer", task: "A", effort: "low" },
				{ agent: "verifier", task: "B", effort: "low" },
			],
		},
		agents: AGENTS,
		deps: stubDeps(),
		host: stubHost(),
		concurrency: 1,
		onProgress: (t) => updates.push(t),
		delegateFn: spyTicks,
	});
	// Per task: running(1) + read a.ts(1, 2 repeats coalesced) + grep foo(1) + completed(1) = 4, plus initial(1) = 9.
	assert.equal(updates.length, 9);
	assert.ok(updates.some((u) => u.includes("read a.ts")));
	assert.ok(updates.some((u) => u.includes("grep foo")));
});

test("end-to-end parallel run through delegate-neon bridge enforces per-agent tool allowlists and blocks recursion", async () => {
	const neonPkgDir = fileURLToPath(new URL("../../delegate-neon", import.meta.url));
	const fakeAgy = join(neonPkgDir, "tests", "fixtures", "fake-agy.mjs");
	const fixture = join(neonPkgDir, "tests", "fixtures", "agy-write-run.jsonl");

	const dir = mkdtempSync(join(tmpdir(), "subagent-e2e-"));
	const configDir = join(dir, "agy-config");
	const fakeShim = join(dir, "mcp-shim.js");
	writeFileSync(fakeShim, "// test shim placeholder\n");
	const inst = installNeonAgy({ configDir, shimPath: fakeShim });
	assert.equal(inst.ok, true, inst.error);

	process.env.FAKE_AGY_OUT = join(dir, "call.json");
	process.env.FAKE_AGY_MODE = "replay";
	process.env.FAKE_AGY_FIXTURE = fixture;

	const executed: string[] = [];
	const host: ToolHost = {
		tools: () => [
			{ name: "read", description: "read", inputSchema: { type: "object", properties: {} } },
			{ name: "write", description: "write", inputSchema: { type: "object", properties: {} } },
			{ name: "bash", description: "bash", inputSchema: { type: "object", properties: {} } },
			{ name: "delegate_neon", description: "neon", inputSchema: { type: "object", properties: {} } },
			{ name: "subagent", description: "sub", inputSchema: { type: "object", properties: {} } },
		],
		async execute(name) {
			executed.push(name);
			return { content: [{ type: "text", text: `ok:${name}` }] };
		},
	};

	const deps: DelegateDeps = {
		config: () => defaultConfig(),
		executable: () => fakeAgy,
		models: async () => MODELS,
		cwd: () => dir,
		configDir,
		shimPath: fakeShim,
	};

	// `verifier` allows ["read", "bash", "subagent", "delegate_neon"] — write must be denied, bash allowed
	const res = await runSubagents({
		params: {
			tasks: [
				{ agent: "verifier", task: "Run tests", effort: "low" },
				{ agent: "reviewer", task: "Review code", effort: "low" },
			],
		},
		agents: AGENTS,
		deps,
		host,
	});

	assert.equal(res.isError, false);
	assert.equal(res.details.runs.length, 2);
	const [verifierRun, reviewerRun] = res.details.runs;
	// In agy-write-run.jsonl, fake-agy calls `write` and `bash`:
	// - verifier has ["read", "bash"] -> write denied, bash succeeds
	assert.ok(verifierRun.delegation.denied.includes("pi-neon/write"));
	assert.equal(verifierRun.delegation.commands.length, 1);
	// - reviewer has ["read", "grep", "find", "ls"] -> both write and bash denied
	assert.ok(reviewerRun.delegation.denied.includes("pi-neon/write"));
	assert.ok(reviewerRun.delegation.denied.includes("pi-neon/bash"));
	assert.equal(reviewerRun.delegation.commands.length, 0);
	assert.deepEqual(executed, ["bash"]);
});
