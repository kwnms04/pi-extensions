// delegate_neon: run one isolated `agy --print` turn with the Neon worker agent
// and expose only Pi's tools over a per-run Unix socket MCP bridge.
// Nothing of Pi's system prompt or history goes to agy; agy keeps its own
// default prompt while its built-in tools and user customizations are blocked.
import { type ChildProcess, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { inspectNeonAgy, MCP_SERVER_NAME, WORKER_AGENT } from "./agent-file.ts";
import { type AgyModel, agyModelName } from "./agy-models.ts";
import type { NeonConfig } from "./config.ts";
import { debug } from "./debug.ts";
import { type ActiveMcpBridge, startMcpBridge, type ToolHost } from "./mcp-bridge.ts";

export const MAX_RESULT_CHARS = 50_000;
export const KILL_GRACE_MS = 5_000;
const RECENT_STEPS = 5;

export type DelegationStatus = "completed" | "error" | "aborted";

export interface DelegateParams {
	task: string;
	mode?: "read" | "write";
	/** Explicit Pi tool allowlist; overrides `mode` when provided. */
	allowedTools?: readonly string[];
	/** Pi tool names that must never be exposed to Neon (defaults to `["delegate_neon"]`). */
	excludeTools?: readonly string[];
	/** Override configured model id for this run. */
	model?: string;
	effort?: string;
	thread?: string;
	/** Display label for progress and report headers (defaults to `"Neon"`). */
	label?: string;
}

export interface Delegation {
	status: DelegationStatus;
	thread?: string;
	files: string[];
	commands: { command: string; ok: boolean }[];
	usage: { input: number; output: number; cacheRead: number };
	elapsedMs: number;
	/** Tool calls refused by agy permissions or the Pi tool bridge. */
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
	config(): NeonConfig;
	executable(): string | undefined;
	/** agy's model list; may fetch it on demand. */
	models(): Promise<AgyModel[] | undefined>;
	cwd(): string;
	configDir?: string;
	shimPath?: string;
	killGraceMs?: number;
}

export type ProgressFn = (text: string) => void;

/**
 * Per-run permission rules passed via `--settings` (user settings.json stays untouched):
 * - Allow only the `pi-neon` MCP bridge server.
 * - Explicitly deny agy built-in file/shell/URL actions and every other user MCP server
 *   (`deny` beats `allow`, so permissive rules in user settings.json cannot leak in).
 */
export function permissionsFor(otherMcpServers: readonly string[] = []): { permissions: { allow: string[]; deny: string[] } } {
	return {
		permissions: {
			allow: [`mcp(${MCP_SERVER_NAME}/*)`],
			deny: [
				"read(*)",
				"write_file(*)",
				"command(*)",
				"read_url(*)",
				...otherMcpServers.map((name) => `mcp(${name}/*)`),
			],
		},
	};
}

export function agyArgs(p: {
	task: string;
	agent: string;
	model: string;
	otherMcpServers?: readonly string[];
	thread?: string;
}): string[] {
	return [
		`--print=${p.task}`,
		"--output-format",
		"stream-json",
		"--disable-slash-commands",
		"--agent",
		p.agent,
		"--model",
		p.model,
		"--settings",
		JSON.stringify(permissionsFor(p.otherMcpServers)),
		...(p.thread ? ["--conversation", p.thread] : []),
	];
}

function oneLine(s: string, max = 100): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Folds agy stream-json events and Pi bridge observations into the summary. */
class Collector {
	thread?: string;
	files = new Set<string>();
	commands: { command: string; ok: boolean }[] = [];
	recent: string[] = [];
	usage = { input: 0, output: 0, cacheRead: 0 };
	lastText = new Map<number, string>();
	denied: string[] = [];
	violation?: string;
	result?: { status?: string; response?: string; error?: string; finishedReason?: string };

	pushRecent(label: string): void {
		const line = oneLine(label);
		if (!line) return;
		this.recent.push(line);
		if (this.recent.length > RECENT_STEPS) this.recent.shift();
	}

	feed(ev: any, onViolation: (reason: string) => void): void {
		const cid = ev?.conversation_id ?? ev?.step_update?.conversation_id ?? ev?.result?.conversation_id;
		if (typeof cid === "string" && cid) this.thread = cid;
		if (ev?.event === "result") {
			const r = ev.result ?? {};
			if (Array.isArray(r.denied_actions)) {
				for (const d of r.denied_actions) this.denied.push(String(d?.action ?? d?.display_name ?? "?"));
			}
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
		const failed = s.state === "ERROR" || !!s.tool_info?.error;
		if (s.state === "DONE" && !failed) {
			// agy may report our MCP tools either via call_mcp_tool or as a direct `mcp_<server>_<tool>` call.
			if (name.startsWith(`mcp_${MCP_SERVER_NAME}_`)) return;
			if (name !== "call_mcp_tool") {
				this.violation = `agy executed disallowed non-Pi tool: ${name}`;
				onViolation(this.violation);
				return;
			}
			const server = typeof params?.ServerName === "string" ? params.ServerName : "";
			if (server && server !== MCP_SERVER_NAME) {
				this.violation = `agy executed foreign MCP server: ${server}`;
				onViolation(this.violation);
			}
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

export function progressText(c: { recent: string[] }, elapsedMs: number, label = "Neon"): string {
	return [`${label} working… ${formatElapsed(elapsedMs)}`, ...c.recent.map((r) => `  ${r}`)].join("\n");
}

function trimList(items: readonly string[], keep: number): string[] {
	if (items.length <= keep) return [...items];
	return [...items.slice(0, keep), `  ... (+${items.length - keep} more)`];
}

function buildSummary(d: Delegation, maxFiles: number, maxCommands: number): string {
	return [
		`status: ${d.status}${d.cause ? ` (${d.cause})` : ""}`,
		`thread: ${d.thread ?? "(none)"}`,
		`tokens: ${d.usage.input} in, ${d.usage.output} out, ${d.usage.cacheRead} cached (this delegation)`,
		`time: ${formatElapsed(d.elapsedMs)}`,
		`files modified (${d.files.length}):${d.files.length ? "" : " none"}`,
		...trimList(
			d.files.map((f) => `  ${f}`),
			maxFiles,
		),
		`commands run (${d.commands.length}):${d.commands.length ? "" : " none"}`,
		...trimList(
			d.commands.map((c) => `  [${c.ok ? "ok" : "failed"}] ${oneLine(c.command, 200)}`),
			maxCommands,
		),
		...(d.denied.length ? [`denied by permissions: ${[...new Set(d.denied)].join(", ")}`] : []),
	].join("\n");
}

/** Result text for the commanding model: report first, then what the bridge observed. */
export function formatResult(d: Delegation, max = MAX_RESULT_CHARS, label = "Neon"): string {
	const header = `--- ${label}'s report ---\n`;
	const footerPrefix = "\n\n--- observed by the bridge ---\n";
	let summary = buildSummary(d, d.files.length, d.commands.length);
	const minReportRoom = Math.min(400, Math.floor(max / 2));
	if (header.length + footerPrefix.length + summary.length + minReportRoom > max) {
		summary = buildSummary(d, 5, 5);
	}
	if (header.length + footerPrefix.length + summary.length + minReportRoom > max) {
		summary = buildSummary(d, 0, 0);
	}
	let footer = `${footerPrefix}${summary}`;
	const note = "\n[report truncated]";
	const maxFooter = Math.max(0, max - header.length - note.length);
	if (footer.length > maxFooter) footer = `${footer.slice(0, Math.max(0, maxFooter - 1))}…`;
	const room = Math.max(0, max - header.length - footer.length);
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

function abortedEarly(startedAt: number, label: string): DelegateResult {
	const details: Delegation = {
		status: "aborted",
		files: [],
		commands: [],
		denied: [],
		usage: { input: 0, output: 0, cacheRead: 0 },
		elapsedMs: Date.now() - startedAt,
		cause: "aborted by the user",
		report: "",
	};
	return { text: formatResult(details, MAX_RESULT_CHARS, label), isError: false, details };
}

export async function delegate(
	deps: DelegateDeps,
	params: DelegateParams,
	host: ToolHost,
	signal?: AbortSignal,
	onProgress?: ProgressFn,
): Promise<DelegateResult> {
	const startedAt = Date.now();
	const label = params.label?.trim() || "Neon";
	if (signal?.aborted) return abortedEarly(startedAt, label);

	const config = deps.config();
	const exe = deps.executable();
	if (!config.enabled) return failure("disabled in neon.json (enabled)", startedAt);
	if (!exe) return failure("the agy executable was not found", startedAt);

	const install = inspectNeonAgy({ configDir: deps.configDir, shimPath: deps.shimPath });
	if (install.mcpError) return failure(install.mcpError, startedAt);
	if (!install.shimExists) return failure(`MCP shim not found at ${install.shimPath}`, startedAt);
	if (!install.ready) return failure("agy integration is not installed or outdated; run /neon install", startedAt);

	const models = await deps.models();
	if (signal?.aborted) return abortedEarly(startedAt, label);
	const modelId = params.model ?? config.model;
	const model = models?.find((m) => m.id === modelId);
	if (!model) return failure(`agy does not offer ${modelId}${models ? ` (available: ${models.map((m) => m.id).join(", ")})` : "; is agy signed in?"}`, startedAt);
	const modelName = agyModelName(model, params.effort ?? config.effort);
	if (!modelName) return failure(`no thinking level known for ${model.id}`, startedAt);

	const mode = params.mode ?? "write";
	let cwd = deps.cwd();
	try {
		cwd = realpathSync(cwd);
	} catch {}

	const c = new Collector();
	const emit = () => onProgress?.(progressText(c, Date.now() - startedAt, label));
	const runAbort = new AbortController();

	let bridge: ActiveMcpBridge;
	try {
		bridge = await startMcpBridge({
			host,
			mode,
			allowedTools: params.allowedTools,
			excludeTools: params.excludeTools,
			cwd,
			signal: runAbort.signal,
			observe: {
				onStart(name, target) {
					c.pushRecent(`${name} ${target}`);
					emit();
				},
				onFileModified(path) {
					c.files.add(path);
				},
				onCommand(command, ok) {
					c.commands.push({ command, ok });
				},
				onDenied(action) {
					c.denied.push(action);
				},
			},
		});
	} catch (err) {
		return failure(`could not start Pi tool bridge: ${err instanceof Error ? err.message : String(err)}`, startedAt);
	}

	const args = agyArgs({
		task: params.task,
		agent: WORKER_AGENT,
		model: modelName,
		otherMcpServers: install.otherMcpServers,
		thread: params.thread,
	});
	debug("neon spawn", { exe, cwd, mode, otherMcpServers: install.otherMcpServers, args: args.map((a) => (a.startsWith("--print=") ? "--print=…" : a)) });

	let proc: ChildProcess;
	try {
		proc = spawn(exe, args, {
			cwd,
			env: { ...process.env, PWD: cwd, AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...bridge.env },
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (err) {
		await bridge.close();
		return failure(`could not start agy: ${err instanceof Error ? err.message : String(err)}`, startedAt);
	}

	let stopReason: string | undefined;
	let killTimer: NodeJS.Timeout | undefined;
	const stop = (reason: string) => {
		if (!runAbort.signal.aborted) runAbort.abort();
		if (stopReason || proc.exitCode !== null || proc.signalCode) return;
		stopReason = reason;
		proc.kill("SIGTERM");
		killTimer = setTimeout(() => proc.kill("SIGKILL"), deps.killGraceMs ?? KILL_GRACE_MS);
	};
	const onAbort = () => stop("aborted by the user");
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	const limit = config.timeoutMin ? setTimeout(() => stop(`time limit of ${config.timeoutMin} min reached`), config.timeoutMin * 60_000) : undefined;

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
			c.feed(JSON.parse(line), (reason) => stop(reason));
		} catch {}
	});
	const exited = new Promise<void>((resolve) => {
		proc.once("error", (err) => {
			stderr.push(String(err));
			resolve();
		});
		proc.once("close", () => resolve());
	});

	try {
		await exited;
		await linesDone;
	} finally {
		clearInterval(ticker);
		clearTimeout(limit);
		clearTimeout(killTimer);
		signal?.removeEventListener("abort", onAbort);
		if (!runAbort.signal.aborted) runAbort.abort();
		await bridge.close();
	}

	const r = c.result;
	const errText = lastLine(stderr.join(""));
	let status: DelegationStatus;
	let cause: string | undefined;
	if (c.violation) {
		status = "error";
		cause = c.violation;
	} else if (stopReason || r?.finishedReason === "interrupted") {
		status = "aborted";
		cause = stopReason ?? "interrupted";
	} else if (r && r.status === "SUCCESS") {
		status = "completed";
	} else {
		status = "error";
		cause = oneLine(r?.error || errText || "agy ended without a result", 300);
	}
	const details: Delegation = {
		status,
		thread: c.thread,
		files: [...c.files],
		commands: c.commands,
		denied: c.denied,
		usage: c.usage,
		elapsedMs: Date.now() - startedAt,
		cause,
		report: c.report(),
	};
	return { text: formatResult(details, MAX_RESULT_CHARS, label), isError: status === "error", details };
}
