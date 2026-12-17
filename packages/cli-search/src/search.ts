// Non-interactive web search via isolated `claude -p` and `agy --print=...` invocations.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyConfigDir, listAgyMcpServers } from "./cli.ts";
import type { CliSearchConfig } from "./config.ts";
import { debug } from "./debug.ts";

export type SearchProvider = "claude" | "agy";

export const MAX_OUTPUT_CHARS = 12_000;
export const MAX_SOURCES = 20;
export const KILL_GRACE_MS = 3_000;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

/** Env vars set by Claude Code / Agent SDK that could interfere with a nested `claude -p` call. */
export const CLAUDE_STRIP_ENV_VARS = [
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_AGENT_SDK_VERSION",
	"CLAUDE_CODE_SSE_PORT",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDE_CODE_PARENT_SESSION_ID",
	"CLAUDE_CODE_SIMPLE",
	"CLAUDE_CODE_SAFE_MODE",
] as const;

export interface ParsedSearchResult {
	answer: string;
	sources: string[];
	parsed: boolean;
}

export interface SearchDetails {
	provider: SearchProvider;
	status: "ok" | "error" | "timeout" | "aborted";
	model?: string;
	elapsedMs: number;
	sources: string[];
	cause?: string;
}

export interface SearchRunResult {
	text: string;
	isError: boolean;
	details: SearchDetails;
}

export interface RunSearchDeps {
	config(): CliSearchConfig;
	executable(provider: SearchProvider): string | undefined;
	/** Optional override for agy's config directory (read-only MCP server name lookup). */
	agyConfigDir?: string;
	/** Test seam: base environment passed to env builders. */
	env?: NodeJS.ProcessEnv;
	/** Test seam: override neutral cwd instead of creating a temp dir. */
	neutralCwd?: string;
	/** Test seam: override SIGKILL grace window after SIGTERM. */
	killGraceMs?: number;
	/** Test seam: override child_process.spawn. */
	spawn?: typeof spawn;
}

export function buildSearchPrompt(query: string): string {
	return [
		"Use web search to answer the following query concisely and accurately.",
		"Do not run shell commands, access local files, or use any tool other than web search.",
		'At the end, include a "Sources:" section listing the source URLs as plain http(s) URLs, one per line prefixed with "- ".',
		"",
		`Query: ${query.trim()}`,
	].join("\n");
}

export function buildClaudeArgs(opts: { query: string; model?: string }): string[] {
	return [
		"-p",
		...(opts.model ? ["--model", opts.model] : []),
		"--safe-mode",
		"--tools",
		"WebSearch",
		"--allowedTools",
		"WebSearch",
		"--permission-mode",
		"dontAsk",
		"--permission-prompts",
		"none",
		"--strict-mcp-config",
		"--setting-sources",
		"",
		"--disable-slash-commands",
		"--no-session-persistence",
		"--no-chrome",
		"--output-format",
		"json",
		"--",
		buildSearchPrompt(opts.query),
	];
}

export function buildClaudeEnv(neutralCwd: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	for (const key of CLAUDE_STRIP_ENV_VARS) delete env[key];
	env.PWD = neutralCwd;
	env.ENABLE_CLAUDEAI_MCP_SERVERS = "0";
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
	env.DISABLE_AUTO_COMPACT = "1";
	return env;
}

/**
 * Per-run agy permission rules passed via `--settings` (never touches user settings files):
 * - Allow `search_web(*)`.
 * - Explicitly deny local file access, shell commands, arbitrary URL fetches, browser,
 *   and every configured MCP server (`deny` beats `allow`).
 */
export function agyPermissions(mcpServers: readonly string[] = []): { permissions: { allow: string[]; deny: string[] } } {
	const uniqueServers = [...new Set(mcpServers.map((s) => s.trim()).filter(Boolean))];
	return {
		permissions: {
			allow: ["search_web(*)"],
			deny: [
				"read(*)",
				"write_file(*)",
				"command(*)",
				"read_url(*)",
				"browser(*)",
				"mcp(*)",
				...uniqueServers.map((name) => `mcp(${name}/*)`),
			],
		},
	};
}

export function buildAgyArgs(opts: { query: string; model?: string; mcpServers?: readonly string[] }): string[] {
	return [
		`--print=${buildSearchPrompt(opts.query)}`,
		"--output-format",
		"json",
		"--disable-slash-commands",
		...(opts.model ? ["--model", opts.model] : []),
		"--settings",
		JSON.stringify(agyPermissions(opts.mcpServers)),
	];
}

export function buildAgyEnv(neutralCwd: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	for (const key of Object.keys(env)) {
		if (key.startsWith("PI_NEON_")) delete env[key];
	}
	env.PWD = neutralCwd;
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	return env;
}

export type CliOutputEnvelope =
	| { kind: "ok"; text: string }
	| { kind: "error"; error: string }
	| { kind: "raw"; text: string };

function parseJsonObject(stdout: string): Record<string, unknown> | undefined {
	const trimmed = stdout.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = JSON.parse(trimmed);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch {}
	const lines = trimmed.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].trim();
		if (!line.startsWith("{") || !line.endsWith("}")) continue;
		try {
			const parsed = JSON.parse(line);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		} catch {}
	}
	return undefined;
}

export function parseClaudeOutput(stdout: string): CliOutputEnvelope {
	const obj = parseJsonObject(stdout);
	if (!obj) return { kind: "raw", text: stdout.trim() };
	const isError = obj.is_error === true || (typeof obj.subtype === "string" && obj.subtype !== "success");
	if (isError) {
		const errMsg =
			(typeof obj.result === "string" && obj.result.trim()) ||
			(Array.isArray(obj.errors) && obj.errors.map(String).filter(Boolean).join("; ")) ||
			(typeof obj.error === "string" && obj.error.trim()) ||
			(typeof obj.subtype === "string" ? obj.subtype : "claude CLI returned an error");
		return { kind: "error", error: errMsg };
	}
	if (typeof obj.result === "string") return { kind: "ok", text: obj.result };
	return { kind: "raw", text: stdout.trim() };
}

export function parseAgyOutput(stdout: string): CliOutputEnvelope {
	const obj = parseJsonObject(stdout);
	if (!obj) {
		const trimmed = stdout.trim();
		if (/^Error:\s+/i.test(trimmed)) return { kind: "error", error: trimmed };
		return { kind: "raw", text: trimmed };
	}
	const hasError =
		(typeof obj.status === "string" && obj.status !== "SUCCESS") ||
		(typeof obj.error === "string" && obj.error.trim().length > 0);
	if (hasError) {
		const errMsg =
			(typeof obj.error === "string" && obj.error.trim()) ||
			(typeof obj.message === "string" && obj.message.trim()) ||
			(typeof obj.response === "string" && obj.response.trim()) ||
			(typeof obj.status === "string" ? `agy status: ${obj.status}` : "agy CLI returned an error");
		return { kind: "error", error: errMsg };
	}
	if (typeof obj.response === "string") return { kind: "ok", text: obj.response };
	return { kind: "raw", text: stdout.trim() };
}

function cleanUrl(raw: string): string | undefined {
	let s = raw.trim();
	while (s.length > 0) {
		const last = s[s.length - 1];
		if (/[.,;:!?'"\]>}*]/.test(last)) {
			s = s.slice(0, -1);
			continue;
		}
		if (last === ")") {
			let open = 0;
			let close = 0;
			for (const ch of s) {
				if (ch === "(") open++;
				else if (ch === ")") close++;
			}
			if (close > open) {
				s = s.slice(0, -1);
				continue;
			}
		}
		break;
	}
	try {
		const u = new URL(s);
		if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
		return s;
	} catch {
		return undefined;
	}
}

export function extractUrls(text: string): string[] {
	const seen = new Set<string>();
	const matches = text.match(/https?:\/\/[^\s<>"'`]+/g) ?? [];
	for (const match of matches) {
		const cleaned = cleanUrl(match);
		if (cleaned) seen.add(cleaned);
	}
	return [...seen];
}

const SOURCES_HEADING_RE = /^\s*(?:#{1,6}\s+|\*\*|__)?(?:sources?|references?|citations?|출처)(?:\s+urls?)?(?:\*\*|__)?\s*:?\s*$/i;

function stripTrailingSourcesSection(text: string): string {
	const lines = text.split("\n");
	let headingIdx = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (SOURCES_HEADING_RE.test(lines[i])) {
			headingIdx = i;
			break;
		}
	}
	if (headingIdx <= 0) return text;
	const head = lines.slice(0, headingIdx).join("\n").trim();
	const tail = lines.slice(headingIdx + 1).join("\n").trim();
	if (!head || !tail) return text;
	// Only strip if the trailing block actually holds URLs and no subsequent heading.
	if (extractUrls(tail).length === 0) return text;
	if (/^\s*#{1,6}\s+/m.test(tail)) return text;
	return head;
}

function tryParseStructuredJson(raw: string): ParsedSearchResult | undefined {
	let candidate = raw.trim();
	const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(candidate);
	if (fence) candidate = fence[1].trim();
	if (!candidate.startsWith("{") || !candidate.endsWith("}")) return undefined;
	try {
		const obj = JSON.parse(candidate) as unknown;
		if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
		const rec = obj as Record<string, unknown>;
		if (typeof rec.answer !== "string") return undefined;
		const answer = rec.answer.trim();
		const fromField: string[] = [];
		if (Array.isArray(rec.sources)) {
			for (const item of rec.sources) {
				const rawUrl =
					typeof item === "string"
						? item
						: item && typeof item === "object" && typeof (item as Record<string, unknown>).url === "string"
							? String((item as Record<string, unknown>).url)
							: "";
				const cleaned = cleanUrl(rawUrl);
				if (cleaned) fromField.push(cleaned);
			}
		}
		const sources = [...new Set(fromField.length ? fromField : extractUrls(answer))];
		return { answer, sources, parsed: true };
	} catch {
		return undefined;
	}
}

export function parseSearchText(raw: string): ParsedSearchResult {
	const trimmed = raw.trim();
	if (!trimmed) return { answer: "", sources: [], parsed: false };
	const structured = tryParseStructuredJson(trimmed);
	if (structured) return structured;
	const sources = extractUrls(trimmed);
	const answer = sources.length > 0 ? stripTrailingSourcesSection(trimmed) : trimmed;
	return { answer: answer || trimmed, sources, parsed: sources.length > 0 };
}

export function truncateText(text: string, maxChars = MAX_OUTPUT_CHARS): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const note = "\n[truncated]";
	if (maxChars <= note.length) return text.slice(0, maxChars);
	return text.slice(0, maxChars - note.length).trimEnd() + note;
}

export function formatSearchOutput(parsed: ParsedSearchResult, rawFallback: string, maxChars = MAX_OUTPUT_CHARS): string {
	const answer = parsed.answer.trim() || rawFallback.trim();
	if (!answer && parsed.sources.length === 0) return "(empty search response)";
	if (parsed.sources.length === 0) return truncateText(answer, maxChars);

	const capped = parsed.sources.slice(0, MAX_SOURCES);
	const omitted = parsed.sources.length - capped.length;
	const sourceLines = capped.map((u) => `- ${u}`);
	if (omitted > 0) sourceLines.push(`- ... (+${omitted} more)`);

	const prefix = "\n\nSources:\n";
	const maxSourcesRoom = Math.floor(maxChars / 2);
	let kept = sourceLines;
	let sourcesBlock = `${prefix}${kept.join("\n")}`;
	while (sourcesBlock.length > maxSourcesRoom && kept.length > 1) {
		kept = kept.slice(0, -1);
		const dropped = parsed.sources.length - kept.length;
		sourcesBlock = `${prefix}${kept.join("\n")}\n- ... (+${dropped} more)`;
	}
	if (sourcesBlock.length > maxSourcesRoom) {
		sourcesBlock = truncateText(sourcesBlock, maxSourcesRoom);
	}

	const answerRoom = Math.max(0, maxChars - sourcesBlock.length);
	const body = answer ? truncateText(answer, answerRoom) : "";
	return body ? `${body}${sourcesBlock}` : truncateText(sourcesBlock.trimStart(), maxChars);
}

const AUTH_PATTERNS: Record<SearchProvider, RegExp> = {
	claude: /not logged in|please log in|claude\s+(?:auth\s+)?login|authentication|unauthorized|invalid api key|login required|sign in|oauth.*expired/i,
	agy: /not signed in|sign in|not logged in|agy\s+login|authentication|unauthorized|login required/i,
};

function sanitizeErrorLine(text: string, max = 400): string {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const joined = lines.slice(-3).join(" | ");
	return joined.length > max ? `${joined.slice(0, max - 1)}…` : joined;
}

export function classifyError(provider: SearchProvider, detail: string): string {
	if (AUTH_PATTERNS[provider].test(detail)) {
		return provider === "claude"
			? "claude CLI is not logged in. Run `claude auth login` in a terminal."
			: "agy CLI is not logged in. Run `agy login` in a terminal.";
	}
	const clean = sanitizeErrorLine(detail);
	return clean || `${provider} CLI failed without output`;
}

function appendBounded(buf: { text: string; bytes: number }, chunk: Buffer, limit: number): void {
	if (buf.bytes >= limit) return;
	const remaining = limit - buf.bytes;
	const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
	buf.text += slice.toString("utf8");
	buf.bytes += slice.length;
}

function errorResult(
	provider: SearchProvider,
	status: "error" | "timeout" | "aborted",
	message: string,
	startedAt: number,
	model?: string,
): SearchRunResult {
	const toolName = `${provider}_search`;
	return {
		text: `${toolName}: ${message}`,
		isError: true,
		details: {
			provider,
			status,
			model,
			elapsedMs: Date.now() - startedAt,
			sources: [],
			cause: message,
		},
	};
}

export async function runCliSearch(
	deps: RunSearchDeps,
	provider: SearchProvider,
	params: { query: string; timeoutSec?: number },
	signal?: AbortSignal,
): Promise<SearchRunResult> {
	const startedAt = Date.now();
	const query = params.query.trim();
	const config = deps.config();
	const model = provider === "claude" ? config.claudeModel : config.agyModel;

	if (!query) return errorResult(provider, "error", "query must not be empty", startedAt, model);
	if (signal?.aborted) return errorResult(provider, "aborted", "aborted before start", startedAt, model);
	if (!config.enabled) return errorResult(provider, "error", "disabled in cli-search.json (enabled: false)", startedAt, model);

	const exe = deps.executable(provider);
	if (!exe) {
		const configured = provider === "claude" ? config.claudeExecutable : config.agyExecutable;
		return errorResult(
			provider,
			"error",
			`${provider} executable not found${configured ? ` (${configured})` : " on PATH"}`,
			startedAt,
			model,
		);
	}

	const timeoutSec =
		typeof params.timeoutSec === "number" && Number.isFinite(params.timeoutSec) && params.timeoutSec > 0
			? params.timeoutSec
			: config.timeoutSec;
	const baseEnv = deps.env ?? process.env;

	let neutralCwd = deps.neutralCwd;
	let ownsCwd = false;
	if (!neutralCwd) {
		neutralCwd = mkdtempSync(join(tmpdir(), "pi-cli-search-"));
		ownsCwd = true;
	}

	let args: string[];
	let env: NodeJS.ProcessEnv;
	if (provider === "claude") {
		args = buildClaudeArgs({ query, model });
		env = buildClaudeEnv(neutralCwd, baseEnv);
	} else {
		const mcpServers = listAgyMcpServers(deps.agyConfigDir ?? agyConfigDir(baseEnv));
		args = buildAgyArgs({ query, model, mcpServers });
		env = buildAgyEnv(neutralCwd, baseEnv);
	}

	debug("spawn", { provider, exe, model, timeoutSec, neutralCwd });

	const spawnFn = deps.spawn ?? spawn;
	let proc: ChildProcess;
	try {
		proc = spawnFn(exe, args, {
			cwd: neutralCwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (err) {
		if (ownsCwd) rmSync(neutralCwd, { recursive: true, force: true });
		return errorResult(
			provider,
			"error",
			`failed to start ${provider}: ${err instanceof Error ? err.message : String(err)}`,
			startedAt,
			model,
		);
	}

	const stdoutBuf = { text: "", bytes: 0 };
	const stderrBuf = { text: "", bytes: 0 };
	proc.stdout?.on("data", (d: Buffer) => appendBounded(stdoutBuf, d, MAX_STDOUT_BYTES));
	proc.stderr?.on("data", (d: Buffer) => appendBounded(stderrBuf, d, MAX_STDERR_BYTES));

	let stopKind: "timeout" | "aborted" | undefined;
	let killTimer: NodeJS.Timeout | undefined;
	const terminate = (kind: "timeout" | "aborted") => {
		if (stopKind) return;
		stopKind = kind;
		try {
			proc.kill("SIGTERM");
		} catch {}
		killTimer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {}
		}, deps.killGraceMs ?? KILL_GRACE_MS);
		killTimer.unref?.();
	};

	const onAbort = () => terminate("aborted");
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });

	const timeoutTimer = setTimeout(() => terminate("timeout"), timeoutSec * 1000);
	timeoutTimer.unref?.();

	let spawnError: NodeJS.ErrnoException | undefined;
	let exitCode: number | null = null;
	let exitSignal: NodeJS.Signals | null = null;

	try {
		await new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			proc.once("error", (err) => {
				spawnError = err as NodeJS.ErrnoException;
				done();
			});
			proc.once("close", (code, sig) => {
				exitCode = code;
				exitSignal = sig;
				done();
			});
		});
	} finally {
		clearTimeout(timeoutTimer);
		clearTimeout(killTimer);
		signal?.removeEventListener("abort", onAbort);
		if (ownsCwd) {
			try {
				rmSync(neutralCwd, { recursive: true, force: true });
			} catch {}
		}
	}

	if (stopKind === "aborted") {
		return errorResult(provider, "aborted", "aborted", startedAt, model);
	}
	if (stopKind === "timeout") {
		return errorResult(provider, "timeout", `timed out after ${timeoutSec}s`, startedAt, model);
	}
	if (spawnError) {
		const msg =
			spawnError.code === "ENOENT"
				? `${provider} executable not found (${exe})`
				: `failed to run ${provider}: ${spawnError.message}`;
		return errorResult(provider, "error", msg, startedAt, model);
	}

	const envelope = provider === "claude" ? parseClaudeOutput(stdoutBuf.text) : parseAgyOutput(stdoutBuf.text);
	debug("exit", { provider, exitCode, exitSignal, envelopeKind: envelope.kind, elapsedMs: Date.now() - startedAt });

	if (envelope.kind === "error") {
		const combined = [envelope.error, stderrBuf.text].filter(Boolean).join("\n");
		return errorResult(provider, "error", classifyError(provider, combined), startedAt, model);
	}

	if (exitCode !== 0) {
		const combined = [stderrBuf.text, envelope.text].filter(Boolean).join("\n");
		const cause = classifyError(provider, combined || `${provider} exited with code ${exitCode ?? exitSignal ?? "unknown"}`);
		return errorResult(provider, "error", cause, startedAt, model);
	}

	const rawText = envelope.text;
	if (!rawText.trim()) {
		const fallbackErr = stderrBuf.text.trim();
		if (fallbackErr) {
			return errorResult(provider, "error", classifyError(provider, fallbackErr), startedAt, model);
		}
		return errorResult(provider, "error", `${provider} returned an empty response`, startedAt, model);
	}

	const parsed = parseSearchText(rawText);
	const formatted = formatSearchOutput(parsed, rawText, MAX_OUTPUT_CHARS);
	return {
		text: formatted,
		isError: false,
		details: {
			provider,
			status: "ok",
			model,
			elapsedMs: Date.now() - startedAt,
			sources: parsed.sources.slice(0, MAX_SOURCES),
		},
	};
}
