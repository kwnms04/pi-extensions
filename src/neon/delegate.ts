// delegate_neon: run one `agy --print` turn with the Neon worker agent and
// boil its stream-json events down to a report for the commanding model.
// Nothing of Pi (prompt, tools, history) goes to agy; the task text is all it gets.
import { type ChildProcess, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { type AgyModel, agyModelName } from "../agy-models.ts";
import type { BridgeConfig } from "../config.ts";
import { debug } from "../debug.ts";
import { ensureWorkerAgent } from "./agent-file.ts";

export const MAX_RESULT_CHARS = 20_000;
export const KILL_GRACE_MS = 5_000;
const RECENT_STEPS = 5;
const WRITE_TOOLS = new Set(["write_file", "edit_file"]);

export type DelegationStatus = "completed" | "error" | "aborted";

export interface DelegateParams {
	task: string;
	mode?: "read" | "write";
	effort?: string;
	thread?: string;
}

export interface Delegation {
	status: DelegationStatus;
	thread?: string;
	files: string[];
	commands: { command: string; ok: boolean }[];
	usage: { input: number; output: number; cacheRead: number };
	elapsedMs: number;
	/** Tool calls agy refused under the run's permission rules. */
	denied: string[];
	/** One-line cause when the run failed or was cut short. */
	cause?: string;
	report: string;
}

export interface DelegateResult {
	text: string;
	isError: boolean;
	details: Delegation;
}

export interface DelegateDeps {
	config(): BridgeConfig;
	executable(): string | undefined;
	/** agy's model list; may fetch it on demand. */
	models(): Promise<AgyModel[] | undefined>;
	cwd(): string;
	configDir?: string;
	killGraceMs?: number;
}

export type ProgressFn = (text: string) => void;

/** Permission rules for one run, passed with --settings (user settings stay untouched). */
export function permissionsFor(mode: "read" | "write"): { permissions: { allow: string[]; deny?: string[] } } {
	return mode === "read"
		? { permissions: { allow: ["read(*)"], deny: ["write_file(*)", "command(*)"] } }
		: { permissions: { allow: ["read(*)", "command(*)"] } };
}

export function agyArgs(p: { task: string; agent: string; model: string; mode: "read" | "write"; thread?: string }): string[] {
	return [
		`--print=${p.task}`, "--output-format", "stream-json", "--disable-slash-commands",
		"--agent", p.agent, "--model", p.model, "--settings", JSON.stringify(permissionsFor(p.mode)),
		...(p.thread ? ["--conversation", p.thread] : []),
	];
}

function paramOf(params: Record<string, unknown> | undefined, keys: string[]): string | undefined {
	for (const k of keys) if (typeof params?.[k] === "string" && params[k]) return params[k] as string;
	return undefined;
}

function oneLine(s: string, max = 100): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Folds agy events into the delegation summary. */
class Collector {
	thread?: string;
	files = new Set<string>();
	commands: { command: string; ok: boolean }[] = [];
	recent: string[] = [];
	usage = { input: 0, output: 0, cacheRead: 0 };
	lastText = new Map<number, string>();
	denied: string[] = [];
	result?: { status?: string; response?: string; error?: string; finishedReason?: string };

	feed(ev: any, onStep: () => void): void {
		const cid = ev?.conversation_id ?? ev?.step_update?.conversation_id ?? ev?.result?.conversation_id;
		if (typeof cid === "string" && cid) this.thread = cid;
		if (ev?.event === "result") {
			const r = ev.result ?? {};
			if (Array.isArray(r.denied_actions)) this.denied = r.denied_actions.map((d: any) => String(d?.action ?? d?.display_name ?? "?"));
			this.result = { status: r.status, response: r.response, error: r.error, finishedReason: r.finished_reason };
			return;
		}
		const s = ev?.step_update;
		if (ev?.event !== "step_update" || !s) return;
		if (s.step_type === "agent_response") {
			if (typeof s.text_delta === "string") this.lastText.set(s.step_index, (this.lastText.get(s.step_index) ?? "") + s.text_delta);
			if (s.state === "DONE" && s.usage) {
				this.usage.input += s.usage.input_tokens ?? 0;
				this.usage.output += s.usage.output_tokens ?? 0;
				this.usage.cacheRead += s.usage.cache_read_tokens ?? 0;
			}
			return;
		}
		if (s.step_type !== "tool") return;
		const name: string = s.tool_name ?? s.tool_info?.name ?? "tool";
		const params = s.tool_info?.parameters as Record<string, unknown> | undefined;
		const path = paramOf(params, ["Path", "path", "TargetFile", "AbsolutePath", "file_path"]);
		const command = paramOf(params, ["CommandLine", "command"]);
		const target = path ?? command ?? paramOf(params, ["Query", "Pattern", "Url", "SearchPath", "DirectoryPath"]) ?? "";
		if (s.state === "ACTIVE") {
			this.recent.push(oneLine(`${name} ${target}`));
			if (this.recent.length > RECENT_STEPS) this.recent.shift();
			onStep();
			return;
		}
		const failed = s.state === "ERROR" || !!s.tool_info?.error;
		if (WRITE_TOOLS.has(name) && path && !failed) this.files.add(path);
		if (name === "run_command" && command) {
			const m = /exited with code (-?\d+)/.exec(String(s.tool_info?.output ?? ""));
			this.commands.push({ command, ok: !failed && m?.[1] === "0" });
		}
	}

	/** The final report: agy's `response`, else the text of the last response step. */
	report(): string {
		if (this.result?.response?.trim()) return this.result.response.trim();
		const last = [...this.lastText.entries()].sort((a, b) => a[0] - b[0]).at(-1);
		return last?.[1].trim() ?? "";
	}
}

function formatElapsed(ms: number): string {
	const s = Math.round(ms / 1000);
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

export function progressText(c: { recent: string[] }, elapsedMs: number): string {
	return [`Neon working… ${formatElapsed(elapsedMs)}`, ...c.recent.map((r) => `  ${r}`)].join("\n");
}

/** Result text for the commanding model: report first, then what the bridge observed. */
export function formatResult(d: Delegation, max = MAX_RESULT_CHARS): string {
	const lines = [
		`status: ${d.status}${d.cause ? ` (${d.cause})` : ""}`,
		`thread: ${d.thread ?? "(none)"}`,
		`tokens: ${d.usage.input} in, ${d.usage.output} out, ${d.usage.cacheRead} cached (this delegation)`,
		`time: ${formatElapsed(d.elapsedMs)}`,
		`files modified (${d.files.length}):${d.files.length ? "" : " none"}`,
		...d.files.map((f) => `  ${f}`),
		`commands run (${d.commands.length}):${d.commands.length ? "" : " none"}`,
		...d.commands.map((c) => `  [${c.ok ? "ok" : "failed"}] ${oneLine(c.command, 200)}`),
		...(d.denied.length ? [`denied by permissions: ${[...new Set(d.denied)].join(", ")}`] : []),
	];
	const summary = lines.join("\n");
	const header = "--- Neon's report ---\n";
	const footer = `\n\n--- observed by the bridge ---\n${summary}`;
	const room = Math.max(0, max - header.length - footer.length);
	const note = "\n[report truncated]";
	const report = d.report || "(no report)";
	const body = report.length > room ? report.slice(0, Math.max(0, room - note.length)) + note : report;
	return `${header}${body}${footer}`;
}

function lastLine(text: string): string | undefined {
	return text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
}

function failure(message: string, startedAt: number): DelegateResult {
	const details: Delegation = { status: "error", files: [], commands: [], denied: [], usage: { input: 0, output: 0, cacheRead: 0 }, elapsedMs: Date.now() - startedAt, cause: message, report: message };
	return { text: `delegate_neon unavailable: ${message}`, isError: true, details };
}

export async function delegate(deps: DelegateDeps, params: DelegateParams, signal?: AbortSignal, onProgress?: ProgressFn): Promise<DelegateResult> {
	const startedAt = Date.now();
	const config = deps.config();
	const exe = deps.executable();
	if (!config.neon.enabled) return failure("disabled in the bridge config (neon.enabled)", startedAt);
	if (!exe) return failure("the agy executable was not found", startedAt);
	const models = await deps.models();
	const model = models?.find((m) => m.id === config.neon.model);
	if (!model) return failure(`agy does not offer ${config.neon.model}${models ? ` (available: ${models.map((m) => m.id).join(", ")})` : "; is agy signed in?"}`, startedAt);
	const modelName = agyModelName(model, params.effort ?? config.neon.effort);
	if (!modelName) return failure(`no thinking level known for ${model.id}`, startedAt);

	const mode = params.mode ?? "write";
	const agent = ensureWorkerAgent(config.neon.web, deps.configDir);
	let cwd = deps.cwd();
	try {
		cwd = realpathSync(cwd); // agy judges "inside the work folder" by the real path
	} catch {}
	const args = agyArgs({ task: params.task, agent, model: modelName, mode, thread: params.thread });
	debug("neon spawn", { exe, cwd, args: args.map((a) => (a.startsWith("--print=") ? "--print=…" : a)) });

	const c = new Collector();
	let proc: ChildProcess;
	try {
		proc = spawn(exe, args, { cwd, env: { ...process.env, PWD: cwd, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, stdio: ["ignore", "pipe", "pipe"] });
	} catch (err) {
		return failure(`could not start agy: ${err instanceof Error ? err.message : String(err)}`, startedAt);
	}

	let stopReason: string | undefined;
	let killTimer: NodeJS.Timeout | undefined;
	const stop = (reason: string) => {
		if (stopReason || proc.exitCode !== null || proc.signalCode) return;
		stopReason = reason;
		proc.kill("SIGTERM");
		killTimer = setTimeout(() => proc.kill("SIGKILL"), deps.killGraceMs ?? KILL_GRACE_MS);
	};
	const onAbort = () => stop("aborted by the user");
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	const limit = config.neon.timeoutMin ? setTimeout(() => stop(`time limit of ${config.neon.timeoutMin} min reached`), config.neon.timeoutMin * 60_000) : undefined;

	const emit = () => onProgress?.(progressText(c, Date.now() - startedAt));
	const ticker = onProgress ? setInterval(emit, 1000) : undefined;
	emit();

	const stderr: string[] = [];
	proc.stderr?.on("data", (d: Buffer) => {
		stderr.push(d.toString("utf8"));
		if (stderr.length > 50) stderr.shift();
	});
	const rl = createInterface({ input: proc.stdout! });
	const linesDone = new Promise<void>((r) => rl.once("close", () => r()));
	rl.on("line", (line) => {
		try {
			c.feed(JSON.parse(line), emit);
		} catch {}
	});
	const exited = new Promise<void>((resolve) => {
		proc.once("error", (err) => {
			stderr.push(String(err));
			resolve();
		});
		proc.once("close", () => resolve());
	});
	await exited;
	await linesDone; // buffered lines may still be pending after the process closed
	clearInterval(ticker);
	clearTimeout(limit);
	clearTimeout(killTimer);
	signal?.removeEventListener("abort", onAbort);

	const r = c.result;
	const errText = lastLine(stderr.join(""));
	let status: DelegationStatus;
	let cause: string | undefined;
	if (stopReason || r?.finishedReason === "interrupted") {
		status = "aborted";
		cause = stopReason ?? "interrupted";
	} else if (r && r.status === "SUCCESS") status = "completed";
	else {
		status = "error";
		cause = oneLine(r?.error || errText || "agy ended without a result", 300);
	}
	const details: Delegation = {
		status, thread: c.thread, files: [...c.files], commands: c.commands, denied: c.denied, usage: c.usage,
		elapsedMs: Date.now() - startedAt, cause, report: c.report(),
	};
	return { text: formatResult(details), isError: status === "error", details };
}
