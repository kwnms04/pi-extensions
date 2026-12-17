// Background job manager for opt-in async subagent execution.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DelegateDeps, ToolHost } from "delegate-neon/engine";
import type { AgentConfig } from "./agents.ts";
import {
	formatElapsed,
	resolveSubagentInputs,
	runSubagents,
	SUBAGENT_STOP_TOOL_NAME,
	type SubagentParams,
	type SubagentRunDetails,
	type SubagentRunResult,
} from "./runner.ts";

export const MAX_BACKGROUND_JOBS = 4;
export const SUBAGENT_JOBS_WIDGET_KEY = "subagent-jobs";
export const SUBAGENT_JOB_MESSAGE_TYPE = "subagent-job";

export type SubagentJobStatus = "running" | "completed" | "error" | "stopped";

export interface SubagentJob {
	id: string;
	mode: "single" | "parallel";
	agents: string[];
	status: SubagentJobStatus;
	startedAt: number;
	finishedAt?: number;
	lastProgress: string;
	controller: AbortController;
}

export type RunSubagentsFn = typeof runSubagents;

export type StartJobResult =
	| { ok: true; job: SubagentJob; text: string; details: SubagentRunDetails }
	| { ok: false; text: string; details: SubagentRunDetails };

export interface StopJobResult {
	ok: boolean;
	message: string;
}

function lastProgressLine(text: string): string {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.at(-1) ?? "";
}

export class BackgroundJobManager {
	private nextId = 1;
	private readonly jobs: SubagentJob[] = [];
	private ctx?: ExtensionContext;
	private readonly sendMessage: ExtensionAPI["sendMessage"];
	private readonly runFn: RunSubagentsFn;
	private readonly maxJobs: number;

	constructor(opts: { sendMessage: ExtensionAPI["sendMessage"]; runFn?: RunSubagentsFn; maxJobs?: number }) {
		this.sendMessage = opts.sendMessage;
		this.runFn = opts.runFn ?? runSubagents;
		this.maxJobs = opts.maxJobs ?? MAX_BACKGROUND_JOBS;
	}

	setContext(ctx: ExtensionContext | undefined): void {
		if (!ctx) return;
		this.ctx = ctx;
		if (this.running().length) this.syncWidget();
	}

	running(): SubagentJob[] {
		return this.jobs.filter((j) => j.status === "running");
	}

	all(): readonly SubagentJob[] {
		return this.jobs;
	}

	start(opts: {
		params: SubagentParams;
		agents: readonly AgentConfig[];
		deps: DelegateDeps;
		host: ToolHost;
		ctx?: ExtensionContext;
	}): StartJobResult {
		if (opts.ctx) this.ctx = opts.ctx;

		const validation = resolveSubagentInputs(opts.params, opts.agents);
		if (!validation.ok) {
			return {
				ok: false,
				text: `subagent error: ${validation.error}`,
				details: { mode: opts.params.tasks ? "parallel" : "single", runs: [], elapsedMs: 0 },
			};
		}

		const mode = validation.isParallel ? "parallel" : "single";
		const active = this.running();
		if (active.length >= this.maxJobs) {
			const ids = active.map((j) => j.id).join(", ");
			return {
				ok: false,
				text: `subagent error: Too many running background jobs (${active.length}/${this.maxJobs}: ${ids}). Wait for one to finish or stop one with ${SUBAGENT_STOP_TOOL_NAME}.`,
				details: { mode, runs: [], elapsedMs: 0 },
			};
		}

		const id = `sa${this.nextId++}`;
		const agentNames = validation.inputs.map((r) => r.agent.name);
		const controller = new AbortController();
		const job: SubagentJob = {
			id,
			mode,
			agents: agentNames,
			status: "running",
			startedAt: Date.now(),
			lastProgress: "starting…",
			controller,
		};
		this.jobs.push(job);
		this.syncWidget();

		const startCwd = opts.deps.cwd();
		const fixedDeps: DelegateDeps = { ...opts.deps, cwd: () => startCwd };

		let runPromise: Promise<SubagentRunResult>;
		try {
			runPromise = this.runFn({
				params: opts.params,
				agents: opts.agents,
				deps: fixedDeps,
				host: opts.host,
				signal: controller.signal,
				onProgress: (text) => {
					if (job.status !== "running") return;
					const line = lastProgressLine(text);
					if (line && line !== job.lastProgress) {
						job.lastProgress = line;
						this.syncWidget();
					}
				},
			});
		} catch (err) {
			runPromise = Promise.reject(err);
		}

		void runPromise.then(
			(result) => {
				if (job.status !== "running") return;
				job.status = result.isError ? "error" : "completed";
				job.finishedAt = Date.now();
				this.syncWidget();
				this.deliver(`Subagent job ${job.id} finished.\n\n${result.text}`, {
					...result.details,
					jobId: job.id,
				});
			},
			(err) => {
				if (job.status !== "running") return;
				job.status = "error";
				job.finishedAt = Date.now();
				this.syncWidget();
				const msg = err instanceof Error ? err.message : String(err);
				this.deliver(`Subagent job ${job.id} failed.\n\nsubagent error: ${msg}`, {
					mode: job.mode,
					runs: [],
					elapsedMs: job.finishedAt - job.startedAt,
					jobId: job.id,
				});
			},
		);

		return {
			ok: true,
			job,
			text: `Started subagent job ${id} (${agentNames.join(", ")}). The result arrives automatically as a message when it finishes; do not poll or wait. Stop it with ${SUBAGENT_STOP_TOOL_NAME}.`,
			details: { mode, runs: [], elapsedMs: 0, jobId: id },
		};
	}

	stop(id: string): StopJobResult {
		const jobId = id.trim();
		const job = this.jobs.find((j) => j.id === jobId);
		const runningIds = this.running().map((j) => j.id);
		const runningHint = runningIds.length ? `Running jobs: ${runningIds.join(", ")}.` : "No running background jobs.";

		if (!job) {
			return { ok: false, message: `Unknown subagent job "${jobId}". ${runningHint}` };
		}
		if (job.status !== "running") {
			return { ok: false, message: `Subagent job ${job.id} is not running (status: ${job.status}). ${runningHint}` };
		}

		job.status = "stopped";
		job.finishedAt = Date.now();
		job.controller.abort();
		this.syncWidget();
		return { ok: true, message: `Stopped subagent job ${job.id} (${job.agents.join(", ")}).` };
	}

	stopAll(): number {
		const active = this.running();
		if (!active.length) return 0;
		const now = Date.now();
		for (const job of active) {
			job.status = "stopped";
			job.finishedAt = now;
			job.controller.abort();
		}
		this.syncWidget();
		return active.length;
	}

	formatList(): string {
		if (!this.jobs.length) return "No background subagent jobs in this session.";
		const runningCount = this.running().length;
		const lines = [`Background subagent jobs (${runningCount} running, ${this.jobs.length} total):`];
		for (const job of this.jobs) {
			const elapsed = formatElapsed((job.finishedAt ?? Date.now()) - job.startedAt);
			const detail = job.status === "running" && job.lastProgress ? ` — ${job.lastProgress}` : "";
			lines.push(`  - ${job.id} [${job.status}] ${job.agents.join(", ")} (${elapsed})${detail}`);
		}
		return lines.join("\n");
	}

	private syncWidget(): void {
		if (!this.ctx?.hasUI) return;
		const active = this.running();
		if (!active.length) {
			this.ctx.ui.setWidget(SUBAGENT_JOBS_WIDGET_KEY, undefined);
			return;
		}
		this.ctx.ui.setWidget(
			SUBAGENT_JOBS_WIDGET_KEY,
			active.map((j) => `▸ ${j.id} ${j.agents.join(", ")} · ${j.lastProgress}`),
		);
	}

	private deliver(content: string, details: SubagentRunDetails): void {
		try {
			this.sendMessage(
				{
					customType: SUBAGENT_JOB_MESSAGE_TYPE,
					content,
					display: true,
					details,
				},
				{ triggerTurn: true, deliverAs: "steer" },
			);
		} catch {
			// Ignore delivery errors if the session has already closed.
		}
	}
}
