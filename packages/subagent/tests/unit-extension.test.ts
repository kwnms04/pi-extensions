import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { NeonExtension } from "delegate-neon/engine";
import registerNeon from "../../delegate-neon/src/index.ts";
import registerSubagent, { registerSubagentExtension } from "../src/index.ts";
import { MAX_BACKGROUND_JOBS, type RunSubagentsFn, SUBAGENT_JOB_MESSAGE_TYPE, SUBAGENT_JOBS_WIDGET_KEY } from "../src/jobs.ts";
import type { SubagentRunResult } from "../src/runner.ts";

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

			// Re-enable neon, then run /subagents refresh -> must re-enable subagent + subagent_stop even though delegate-neon disabled it.
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			await subagentsCmd("refresh", ctx);
			assert.deepEqual(activeTools, ["read", "subagent", "subagent_stop"]);

			// User manually excludes subagent while neon stays enabled -> /subagents refresh preserves exclusion.
			activeTools = ["read"];
			await subagentsCmd("refresh", ctx);
			assert.deepEqual(activeTools, ["read"]);

			// session_start with neon disabled deactivates both subagent tools; subsequent /subagents refresh re-enables them.
			activeTools = ["read", "subagent", "subagent_stop"];
			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: false, executable: agy }));
			for (const fn of sessionStartHandlers) fn({}, ctx);
			assert.deepEqual(activeTools, ["read"]);

			writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ enabled: true, executable: agy }));
			await subagentsCmd("refresh", ctx);
			assert.deepEqual(activeTools, ["read", "subagent", "subagent_stop"]);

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

interface DeferredRun {
	opts: Parameters<RunSubagentsFn>[0];
	resolve: (res: SubagentRunResult) => void;
	reject: (err: unknown) => void;
}

function makeOkResult(text: string, mode: "single" | "parallel" = "single"): SubagentRunResult {
	return {
		text,
		isError: false,
		details: { mode, runs: [], elapsedMs: 120 },
	};
}

async function flushMicrotasks(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
}

async function setupBackgroundHarness(runFn: RunSubagentsFn) {
	const root = mkdtempSync(join(tmpdir(), "subagent-bg-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });

	const tools = new Map<string, any>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void>; getArgumentCompletions?: (prefix: string) => any[] }>();
	const handlers = new Map<string, Array<(ev: any, ctx: any) => void>>();
	const sentMessages: Array<{ message: any; options: any }> = [];
	let activeTools = ["read", "subagent", "subagent_stop"];

	const piMock = {
		on: (event: string, fn: any) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerTool: (def: any) => {
			tools.set(def.name, def);
		},
		registerCommand: (name: string, def: any) => {
			commands.set(name, def);
		},
		sendMessage: (message: any, options: any) => {
			sentMessages.push({ message, options });
		},
		getActiveTools: () => [...activeTools],
		getAllTools: () => [...tools.values()],
		setActiveTools: (next: string[]) => {
			activeTools = [...next];
		},
	};

	await registerSubagentExtension(piMock as any, { runFn });

	const notifications: Array<{ msg: string; level: string }> = [];
	const widgets: Array<{ key: string; lines: string[] | undefined }> = [];
	const ctx = {
		cwd: root,
		hasUI: true,
		tools: [],
		executeTool: async () => ({ result: { content: [{ type: "text", text: "ok" }] }, isError: false }),
		isProjectTrusted: () => true,
		ui: {
			notify: (msg: string, level = "info") => notifications.push({ msg, level }),
			setWidget: (key: string, lines: string[] | undefined) => widgets.push({ key, lines }),
		},
	};

	return { root, agentDir, tools, commands, handlers, sentMessages, notifications, widgets, ctx };
}

test("background subagent returns immediately with job id, updates widget, and delivers message on completion", async () => {
	const pending: DeferredRun[] = [];
	const runFn: RunSubagentsFn = (opts) =>
		new Promise<SubagentRunResult>((resolve, reject) => {
			pending.push({ opts, resolve, reject });
		});

	const h = await setupBackgroundHarness(runFn);
	const subagentTool = h.tools.get("subagent");
	const callerAc = new AbortController();

	const res = await subagentTool.execute(
		"call-1",
		{
			background: true,
			tasks: [
				{ agent: "reviewer", task: "Review diff", effort: "low" },
				{ agent: "scout", task: "Find callers", effort: "low" },
			],
		},
		callerAc.signal,
		undefined,
		h.ctx,
	);

	assert.equal(res.isError, false);
	assert.equal(res.details.jobId, "sa1");
	assert.equal(res.details.mode, "parallel");
	assert.match(res.content[0].text, /Started subagent job sa1 \(reviewer, scout\)/);
	assert.equal(pending.length, 1);
	assert.equal(h.sentMessages.length, 0);

	// Aborting the calling tool's signal must NOT abort the background job.
	callerAc.abort();
	assert.equal(pending[0].opts.signal?.aborted, false);

	// cwd is fixed at start time even if ctx.cwd mutates later.
	const initialCwd = h.ctx.cwd;
	h.ctx.cwd = "/some/other/dir";
	assert.equal(pending[0].opts.deps.cwd(), initialCwd);

	// Widget shows initial line and updates on progress.
	assert.deepEqual(h.widgets.at(-1), { key: SUBAGENT_JOBS_WIDGET_KEY, lines: ["▸ sa1 reviewer, scout · starting…"] });
	pending[0].opts.onProgress?.("Subagents: 0/2 done (1s)\n  [running] scout #2 — grep foo");
	assert.deepEqual(h.widgets.at(-1), {
		key: SUBAGENT_JOBS_WIDGET_KEY,
		lines: ["▸ sa1 reviewer, scout · [running] scout #2 — grep foo"],
	});

	// On completion, widget clears and sendMessage is called once with steer + triggerTurn.
	pending[0].resolve(makeOkResult("All done!", "parallel"));
	await flushMicrotasks();

	assert.deepEqual(h.widgets.at(-1), { key: SUBAGENT_JOBS_WIDGET_KEY, lines: undefined });
	assert.equal(h.sentMessages.length, 1);
	assert.equal(h.sentMessages[0].message.customType, SUBAGENT_JOB_MESSAGE_TYPE);
	assert.equal(h.sentMessages[0].message.display, true);
	assert.match(h.sentMessages[0].message.content, /^Subagent job sa1 finished\.\n\nAll done!$/);
	assert.equal(h.sentMessages[0].message.details.jobId, "sa1");
	assert.deepEqual(h.sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
});

test("background validation errors return synchronously and start no job", async () => {
	let runCalls = 0;
	const runFn: RunSubagentsFn = async () => {
		runCalls++;
		return makeOkResult("should not run");
	};

	const h = await setupBackgroundHarness(runFn);
	const subagentTool = h.tools.get("subagent");

	// Unknown agent
	const unknown = await subagentTool.execute(
		"call-1",
		{ agent: "nonexistent", task: "Do work", effort: "low", background: true },
		undefined,
		undefined,
		h.ctx,
	);
	assert.equal(unknown.isError, true);
	assert.match(unknown.content[0].text, /Unknown agent "nonexistent"/);

	// Missing effort
	const noEffort = await subagentTool.execute(
		"call-2",
		{ agent: "scout", task: "Do work", background: true },
		undefined,
		undefined,
		h.ctx,
	);
	assert.equal(noEffort.isError, true);
	assert.match(noEffort.content[0].text, /missing "effort"/);

	// Blocking broken project agent file
	mkdirSync(join(h.root, ".pi", "agents"), { recursive: true });
	writeFileSync(join(h.root, ".pi", "agents", "scout.md"), "---\nname: scout\nmode: invalid\n---\nBroken\n");
	const broken = await subagentTool.execute(
		"call-3",
		{ agent: "scout", task: "Do work", effort: "low", background: true },
		undefined,
		undefined,
		h.ctx,
	);
	assert.equal(broken.isError, true);
	assert.match(broken.content[0].text, /Failed to load agent definition/);

	assert.equal(runCalls, 0);
	assert.equal(h.widgets.length, 0);
	assert.equal(h.sentMessages.length, 0);
});

test("subagent_stop aborts running job without sending turn-triggering message and errors on unknown/finished id", async () => {
	const pending: DeferredRun[] = [];
	const runFn: RunSubagentsFn = (opts) =>
		new Promise<SubagentRunResult>((resolve, reject) => {
			pending.push({ opts, resolve, reject });
		});

	const h = await setupBackgroundHarness(runFn);
	const subagentTool = h.tools.get("subagent");
	const stopTool = h.tools.get("subagent_stop");

	await subagentTool.execute("c1", { agent: "scout", task: "Scan", effort: "low", background: true }, undefined, undefined, h.ctx);
	await subagentTool.execute("c2", { agent: "reviewer", task: "Review", effort: "low", background: true }, undefined, undefined, h.ctx);

	// Unknown id lists running jobs
	const bad = await stopTool.execute("s0", { id: "sa99" }, undefined, undefined, h.ctx);
	assert.equal(bad.isError, true);
	assert.match(bad.content[0].text, /sa1, sa2/);

	// Stop sa1 -> aborts its signal and updates widget to only sa2
	const stopped = await stopTool.execute("s1", { id: "sa1" }, undefined, undefined, h.ctx);
	assert.equal(stopped.isError, false);
	assert.equal(pending[0].opts.signal?.aborted, true);
	assert.equal(pending[1].opts.signal?.aborted, false);
	assert.deepEqual(h.widgets.at(-1), { key: SUBAGENT_JOBS_WIDGET_KEY, lines: ["▸ sa2 reviewer · starting…"] });

	// Settling the aborted run sends no message
	pending[0].resolve(makeOkResult("aborted late"));
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 0);

	// Stopping sa1 again reports not running and lists remaining running job sa2
	const again = await stopTool.execute("s2", { id: "sa1" }, undefined, undefined, h.ctx);
	assert.equal(again.isError, true);
	assert.match(again.content[0].text, /not running/);
	assert.match(again.content[0].text, /sa2/);

	// Clean up sa2 via session_shutdown -> aborts signal, clears widget, sends no message
	for (const fn of h.handlers.get("session_shutdown") ?? []) fn({}, h.ctx);
	assert.equal(pending[1].opts.signal?.aborted, true);
	assert.deepEqual(h.widgets.at(-1), { key: SUBAGENT_JOBS_WIDGET_KEY, lines: undefined });
	pending[1].reject(new Error("aborted"));
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 0);
});

test("background job cap of 4 is enforced, run errors deliver message, and /subagents jobs|stop work", async () => {
	const pending: DeferredRun[] = [];
	const runFn: RunSubagentsFn = (opts) =>
		new Promise<SubagentRunResult>((resolve, reject) => {
			pending.push({ opts, resolve, reject });
		});

	const h = await setupBackgroundHarness(runFn);
	const subagentTool = h.tools.get("subagent");
	const subagentsCmd = h.commands.get("subagents")!;

	// Argument completions include jobs and stop
	const topCompletions = subagentsCmd.getArgumentCompletions?.("")?.map((c) => c.value) ?? [];
	assert.ok(topCompletions.includes("jobs"));
	assert.ok(topCompletions.includes("stop"));

	// Start MAX_BACKGROUND_JOBS (4) jobs
	for (let i = 0; i < MAX_BACKGROUND_JOBS; i++) {
		const r = await subagentTool.execute(
			`c${i}`,
			{ agent: "scout", task: `Task ${i}`, effort: "low", background: true },
			undefined,
			undefined,
			h.ctx,
		);
		assert.equal(r.isError, false);
		assert.equal(r.details.jobId, `sa${i + 1}`);
	}

	// 5th job is rejected with cap error
	const over = await subagentTool.execute(
		"c-over",
		{ agent: "scout", task: "Too many", effort: "low", background: true },
		undefined,
		undefined,
		h.ctx,
	);
	assert.equal(over.isError, true);
	assert.match(over.content[0].text, /Too many running background jobs \(4\/4/);
	assert.equal(pending.length, 4);

	// Argument completions for `stop ` list running job ids
	const stopCompletions = subagentsCmd.getArgumentCompletions?.("stop sa")?.map((c) => c.value) ?? [];
	assert.deepEqual(stopCompletions, ["stop sa1", "stop sa2", "stop sa3", "stop sa4"]);

	// /subagents stop sa1 stops sa1 and frees a slot
	await subagentsCmd.handler("stop sa1", h.ctx);
	assert.equal(pending[0].opts.signal?.aborted, true);

	// Now a 5th job (sa5) can start
	const fifth = await subagentTool.execute(
		"c5",
		{ agent: "reviewer", task: "Fifth", effort: "low", background: true },
		undefined,
		undefined,
		h.ctx,
	);
	assert.equal(fifth.isError, false);
	assert.equal(fifth.details.jobId, "sa5");

	// Throwing runFn delivers a failure message with steer + triggerTurn
	pending[1].reject(new Error("boom"));
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 1);
	assert.equal(h.sentMessages[0].message.customType, SUBAGENT_JOB_MESSAGE_TYPE);
	assert.match(h.sentMessages[0].message.content, /Subagent job sa2 failed\.\n\nsubagent error: boom/);
	assert.deepEqual(h.sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });

	// /subagents jobs lists running and finished jobs with states
	h.notifications.length = 0;
	await subagentsCmd.handler("jobs", h.ctx);
	const list = h.notifications.at(-1)?.msg ?? "";
	assert.match(list, /sa1 \[stopped\]/);
	assert.match(list, /sa2 \[error\]/);
	assert.match(list, /sa3 \[running\]/);
	assert.match(list, /sa5 \[running\]/);
});
