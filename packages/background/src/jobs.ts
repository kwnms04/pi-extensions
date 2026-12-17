import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";

export type JobStatus = "running" | "exited" | "failed" | "stopped";
export type JobExec = (cmd: string, cwd: string, opts: { onData: (d: Buffer) => void; signal: AbortSignal }) => Promise<{ exitCode: number | null }>;
export type JobResult = { ok: true; text: string } | { ok: false; error: string };
export interface JobNotification { id: string; exitCode: number | null; log: string; content: string; }
export interface Job {
	id: string; command: string; label: string; log: string; started: number; ended?: number;
	status: JobStatus; exitCode?: number | null; controller: AbortController;
}
export interface JobManagerDeps {
	exec: JobExec; notify: (note: JobNotification) => void; logDir: string;
	now?: () => number; onChange?: () => void;
}

export const DEFAULT_TAIL_LINES = 20;
const TAIL_BYTES = 64 * 1024;
// Models sometimes launch a leading sleep as a timer even though exit notifications arrive automatically.
const SLEEP_TIMER_RE = /^\s*sleep\s+[\d.]+[smh]?\s*($|;|&&|\n)/;
const SLEEP_TIMER_MSG =
	"Don't start a job with sleep to wait: you're woken automatically when a background job exits. Run the command itself, or end your turn to wait.";

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return s < 3600 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h${String(m % 60).padStart(2, "0")}m`;
}

export function shortCommand(command: string): string {
	const s = command
		.split("\n")[0]
		.replace(/^\s*(cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*)+/, "")
		.replace(/^(\w+=("[^"]*"|'[^']*'|\S*)\s+)+/, "")
		.replace(/^\S*\/(?=[^\s/]+(\s|$))/, "")
		.trim();
	return s.length > 50 ? `${s.slice(0, 49)}…` : s;
}

export function tailFile(path: string, lines = DEFAULT_TAIL_LINES): string {
	const count = Number.isFinite(lines) && lines > 0 ? Math.floor(lines) : DEFAULT_TAIL_LINES;
	let fd: number;
	try { fd = openSync(path, "r"); } catch { return "(no output)"; }
	try {
		const size = fstatSync(fd).size;
		if (size === 0) return "(no output)";
		const start = Math.max(0, size - TAIL_BYTES);
		const buf = Buffer.alloc(size - start);
		let text = buf.subarray(0, readSync(fd, buf, 0, buf.length, start)).toString("utf8");
		if (start > 0 && text.includes("\n")) text = text.slice(text.indexOf("\n") + 1);
		return text.trimEnd().split("\n").slice(-count).join("\n") || "(no output)";
	} finally { closeSync(fd); }
}

export function createJobManager(deps: JobManagerDeps) {
	const now = deps.now ?? Date.now;
	const jobs = new Map<string, Job>();
	let nextId = 1;

	const unknown = (id: string) => `No background job ${id}; known: ${[...jobs.keys()].join(", ") || "none"}`;
	const elapsed = (job: Job) => formatDuration((job.ended ?? now()) - job.started);
	const summary = (job: Job) => `${job.id} [${job.status === "exited" ? `exited ${job.exitCode ?? "?"}` : job.status}] ${job.label} · ${elapsed(job)}`;
	const abortJob = (job: Job) => { job.status = "stopped"; job.ended = now(); job.controller.abort(); };

	function start(opts: { command: string; cwd: string; name?: string }): Job {
		if (SLEEP_TIMER_RE.test(opts.command)) throw new Error(SLEEP_TIMER_MSG);
		mkdirSync(deps.logDir, { recursive: true });
		const id = `bg${nextId++}`;
		const log = join(deps.logDir, `${process.pid}-${id}.log`);
		const raw = opts.name?.trim();
		const label = raw ? (raw.length > 50 ? `${raw.slice(0, 49)}…` : raw) : shortCommand(opts.command);
		const controller = new AbortController();
		const job: Job = { id, command: opts.command, label, log, started: now(), status: "running", controller };
		jobs.set(id, job);

		let fd: number | undefined = openSync(log, "w");
		const append = (chunk: Buffer | string) => { if (fd !== undefined) try { writeSync(fd, typeof chunk === "string" ? Buffer.from(chunk) : chunk); } catch {} };
		const closeLog = () => { if (fd !== undefined) { const cur = fd; fd = undefined; try { closeSync(cur); } catch {} } };
		const finish = (status: "exited" | "failed", exitCode: number | null, errMsg?: string) => {
			if (job.status !== "running") return;
			job.status = status;
			job.exitCode = exitCode;
			job.ended = now();
			if (errMsg) append(`\n[bg] ${errMsg}\n`);
			closeLog();
			deps.onChange?.();
			const head = status === "exited"
				? `Background job ${id} (${label}) exited with code ${exitCode ?? "unknown"} after ${elapsed(job)}.`
				: `Background job ${id} (${label}) failed after ${elapsed(job)}: ${errMsg}`;
			deps.notify({ id, exitCode, log, content: `${head}\nLast lines:\n${tailFile(log)}\nlog: ${log}` });
		};

		// Python buffers piped stdout until exit; unbuffered keeps live status/logs useful.
		let run: Promise<{ exitCode: number | null }>;
		try { run = deps.exec(`export PYTHONUNBUFFERED=1; ${opts.command}`, opts.cwd, { onData: append, signal: controller.signal }); }
		catch (err) { run = Promise.reject(err); }
		run
			.then(({ exitCode }) => finish("exited", exitCode ?? null))
			.catch((err: unknown) => finish("failed", null, err instanceof Error ? err.message : String(err)))
			.finally(closeLog);

		deps.onChange?.();
		return job;
	}

	function status(id?: string, lines = DEFAULT_TAIL_LINES): JobResult {
		if (!id) return { ok: true, text: [...jobs.values()].map(summary).join("\n") || "No background jobs." };
		const job = jobs.get(id.trim());
		return job ? { ok: true, text: `${summary(job)}\nlog: ${job.log}\n${tailFile(job.log, lines)}` } : { ok: false, error: unknown(id) };
	}

	function stop(id: string): JobResult {
		const job = jobs.get(id.trim());
		if (!job) return { ok: false, error: unknown(id) };
		if (job.status !== "running") return { ok: true, text: `${job.id} already ${job.status}` };
		abortJob(job);
		deps.onChange?.();
		return { ok: true, text: `Stopped ${job.id}` };
	}

	function stopAll(): void {
		for (const job of jobs.values()) if (job.status === "running") abortJob(job);
		deps.onChange?.();
	}

	return { start, status, stop, stopAll, running: () => [...jobs.values()].filter((j) => j.status === "running") };
}
