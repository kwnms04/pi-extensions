// Subagent execution engine: runs one or multiple markdown-defined agents in
// parallel through delegate-neon's isolated agy + Pi MCP bridge.
import {
	type DelegateDeps,
	type DelegateParams,
	type DelegateResult,
	type Delegation,
	delegate,
	formatResult,
	MAX_RESULT_CHARS,
	type ToolHost,
} from "delegate-neon/engine";
import type { AgentConfig } from "./agents.ts";

export const SUBAGENT_TOOL_NAME = "subagent";
export const MAX_PARALLEL_TASKS = 8;
export const MAX_CONCURRENCY = 4;
export const MAX_PARALLEL_RESULT_CHARS = 24_000;

export interface SubagentTaskInput {
	agent: string;
	task: string;
	thread?: string;
	effort?: string;
}

export interface SubagentParams {
	agent?: string;
	task?: string;
	thread?: string;
	effort?: string;
	tasks?: SubagentTaskInput[];
}

export interface SubagentRunItem {
	agent: string;
	delegation: Delegation;
	isError: boolean;
}

export interface SubagentRunDetails {
	mode: "single" | "parallel";
	runs: SubagentRunItem[];
	elapsedMs: number;
}

export interface SubagentRunResult {
	text: string;
	isError: boolean;
	details: SubagentRunDetails;
}

export type DelegateFn = typeof delegate;

export function composeAgentTask(agent: AgentConfig, task: string, thread?: string): string {
	const cleanTask = task.trim();
	// On resumed threads the role instructions are already in the Neon conversation.
	if (thread || !agent.systemPrompt) return cleanTask;
	return `<role name="${agent.name}">\n${agent.systemPrompt}\n</role>\n\n<task>\n${cleanTask}\n</task>`;
}

function formatElapsed(ms: number): string {
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

function lastProgressStep(progressText: string): string {
	const lines = progressText
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.length > 1 ? lines[lines.length - 1] : "";
}

function fail(message: string, startedAt: number): SubagentRunResult {
	return {
		text: `subagent error: ${message}`,
		isError: true,
		details: { mode: "single", runs: [], elapsedMs: Date.now() - startedAt },
	};
}

function abortedResult(agent: string): DelegateResult {
	const details: Delegation = {
		status: "aborted",
		files: [],
		commands: [],
		denied: [],
		usage: { input: 0, output: 0, cacheRead: 0 },
		elapsedMs: 0,
		cause: "aborted before start",
		report: "",
	};
	return { text: formatResult(details, MAX_RESULT_CHARS, agent), isError: false, details };
}

function toDelegateParams(agent: AgentConfig, item: SubagentTaskInput): DelegateParams {
	return {
		task: composeAgentTask(agent, item.task, item.thread),
		mode: agent.mode,
		...(agent.tools !== undefined ? { allowedTools: agent.tools } : {}),
		excludeTools: [SUBAGENT_TOOL_NAME, "delegate_neon"],
		...(agent.model ? { model: agent.model } : {}),
		...(item.effort ?? agent.effort ? { effort: item.effort ?? agent.effort } : {}),
		...(item.thread ? { thread: item.thread } : {}),
		label: agent.name,
	};
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (true) {
			const idx = next++;
			if (idx >= items.length) return;
			results[idx] = await worker(items[idx], idx);
		}
	});
	await Promise.all(runners);
	return results;
}

export function formatParallelResults(runs: readonly SubagentRunItem[], elapsedMs: number, maxChars = MAX_PARALLEL_RESULT_CHARS): string {
	const completed = runs.filter((r) => r.delegation.status === "completed").length;
	const failed = runs.filter((r) => r.delegation.status === "error").length;
	const aborted = runs.filter((r) => r.delegation.status === "aborted").length;

	const totalUsage = runs.reduce(
		(acc, r) => ({
			input: acc.input + r.delegation.usage.input,
			output: acc.output + r.delegation.usage.output,
			cacheRead: acc.cacheRead + r.delegation.usage.cacheRead,
		}),
		{ input: 0, output: 0, cacheRead: 0 },
	);
	const allFiles = [...new Set(runs.flatMap((r) => r.delegation.files))];

	const header = [
		`Parallel subagents finished (${runs.length} total: ${completed} completed, ${failed} failed${aborted ? `, ${aborted} aborted` : ""}) in ${formatElapsed(elapsedMs)}`,
		`total tokens: ${totalUsage.input} in, ${totalUsage.output} out, ${totalUsage.cacheRead} cached`,
		...(allFiles.length ? [`all modified files (${allFiles.length}): ${allFiles.join(", ")}`] : []),
	].join("\n");

	const perBudget = Math.max(1200, Math.floor((maxChars - header.length - runs.length * 80) / Math.max(1, runs.length)));
	const sections = runs.map((r, i) => {
		const d = r.delegation;
		const title = `=== [${i + 1}/${runs.length}] ${r.agent} (${d.status}, ${formatElapsed(d.elapsedMs)}, thread: ${d.thread ?? "none"}) ===`;
		return `${title}\n${formatResult(d, perBudget, r.agent)}`;
	});

	return `${header}\n\n${sections.join("\n\n")}`;
}

export async function runSubagents(opts: {
	params: SubagentParams;
	agents: readonly AgentConfig[];
	deps: DelegateDeps;
	host: ToolHost;
	signal?: AbortSignal;
	onProgress?: (text: string) => void;
	concurrency?: number;
	delegateFn?: DelegateFn;
}): Promise<SubagentRunResult> {
	const startedAt = Date.now();
	const { params, agents, deps, host, signal, onProgress } = opts;
	const runDelegate = opts.delegateFn ?? delegate;

	const hasSingle = params.agent !== undefined || params.task !== undefined;
	const hasParallel = params.tasks !== undefined;

	if (hasSingle && hasParallel) {
		return fail('Provide either ("agent" + "task") or "tasks", not both.', startedAt);
	}
	if (!hasSingle && !hasParallel) {
		return fail('Provide either ("agent" + "task") for a single run or "tasks" for parallel runs.', startedAt);
	}

	const byName = new Map(agents.map((a) => [a.name, a]));
	const availableHint = agents.length
		? `Available agents: ${agents.map((a) => a.name).join(", ")}`
		: "No agents found. Add markdown agent files under .pi/agents/*.md or ~/.pi/agent/agents/*.md.";

	let inputs: SubagentTaskInput[];
	let isParallel: boolean;

	if (hasParallel) {
		isParallel = true;
		if (!Array.isArray(params.tasks) || params.tasks.length === 0) {
			return fail('"tasks" must be a non-empty array.', startedAt);
		}
		if (params.tasks.length > MAX_PARALLEL_TASKS) {
			return fail(`Too many parallel tasks (${params.tasks.length}). Maximum is ${MAX_PARALLEL_TASKS}.`, startedAt);
		}
		inputs = params.tasks;
	} else {
		isParallel = false;
		if (!params.agent?.trim() || !params.task?.trim()) {
			return fail('Both "agent" and "task" are required for a single run.', startedAt);
		}
		inputs = [{ agent: params.agent.trim(), task: params.task, thread: params.thread, effort: params.effort }];
	}

	// Validate all requested agents and tasks up front before spawning any process.
	const resolved: { agent: AgentConfig; input: SubagentTaskInput }[] = [];
	for (let i = 0; i < inputs.length; i++) {
		const item = inputs[i];
		const name = item.agent?.trim();
		if (!name) return fail(`Task #${i + 1} is missing an agent name.`, startedAt);
		if (!item.task?.trim()) return fail(`Task #${i + 1} (${name}) is missing a task description.`, startedAt);
		if (!item.effort) return fail(`Task #${i + 1} (${name}) is missing "effort" (low|medium|high|xhigh|max).`, startedAt);
		const agent = byName.get(name);
		if (!agent) return fail(`Unknown agent "${name}". ${availableHint}`, startedAt);
		resolved.push({ agent, input: { ...item, agent: name } });
	}

	// Single execution path
	if (!isParallel) {
		const { agent, input } = resolved[0];
		const res = await runDelegate(deps, toDelegateParams(agent, input), host, signal, onProgress);
		return {
			text: res.text,
			isError: res.isError,
			details: {
				mode: "single",
				runs: [{ agent: agent.name, delegation: res.details, isError: res.isError }],
				elapsedMs: Date.now() - startedAt,
			},
		};
	}

	// Parallel execution path
	interface Slot {
		agent: string;
		state: "queued" | "running" | "completed" | "error" | "aborted";
		step: string;
		startedAt?: number;
		elapsedMs?: number;
	}
	const slots: Slot[] = resolved.map(({ agent }) => ({ agent: agent.name, state: "queued", step: "" }));

	let lastEmitAt = 0;
	const emitProgress = () => {
		if (!onProgress) return;
		lastEmitAt = Date.now();
		const finished = slots.filter((s) => s.state !== "queued" && s.state !== "running").length;
		const lines = [`Subagents: ${finished}/${slots.length} done (${formatElapsed(Date.now() - startedAt)})`];
		for (let i = 0; i < slots.length; i++) {
			const s = slots[i];
			const dur =
				s.elapsedMs !== undefined
					? ` (${formatElapsed(s.elapsedMs)})`
					: s.startedAt !== undefined
						? ` (${formatElapsed(Date.now() - s.startedAt)})`
						: "";
			const detail = s.state === "running" && s.step ? ` — ${s.step}` : "";
			lines.push(`  [${s.state}] ${s.agent} #${i + 1}${detail}${dur}`);
		}
		onProgress(lines.join("\n"));
	};

	emitProgress();

	const runs = await mapWithConcurrency(resolved, opts.concurrency ?? MAX_CONCURRENCY, async ({ agent, input }, idx) => {
		if (signal?.aborted) {
			const ab = abortedResult(agent.name);
			slots[idx].state = "aborted";
			slots[idx].elapsedMs = 0;
			emitProgress();
			return { agent: agent.name, delegation: ab.details, isError: false };
		}

		slots[idx].state = "running";
		slots[idx].startedAt = Date.now();
		emitProgress();

		const childProgress = onProgress
			? (text: string) => {
					const step = lastProgressStep(text);
					if (step !== slots[idx].step) {
						slots[idx].step = step;
						emitProgress();
					} else if (Date.now() - lastEmitAt >= 950) {
						emitProgress();
					}
				}
			: undefined;
		const res = await runDelegate(deps, toDelegateParams(agent, input), host, signal, childProgress);

		slots[idx].state = res.details.status;
		slots[idx].elapsedMs = res.details.elapsedMs;
		emitProgress();

		return { agent: agent.name, delegation: res.details, isError: res.isError };
	});

	const elapsedMs = Date.now() - startedAt;
	const allFailed = runs.every((r) => r.isError);
	return {
		text: formatParallelResults(runs, elapsedMs),
		isError: allFailed,
		details: { mode: "parallel", runs, elapsedMs },
	};
}
