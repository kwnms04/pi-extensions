// Discover and parse markdown subagent definitions from:
// - built-in agents (neon, scout, reviewer, researcher; lowest priority, can be overridden by a file)
// - ~/.pi/agent/agents/*.md (user scope)
// - <cwd>/.pi/agents/*.md (project scope, only when the project is trusted; overrides user)
import { EFFORTS, type Effort, piAgentDir } from "delegate-neon/engine";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

export type AgentSource = "builtin" | "user" | "project";

export interface AgentConfig {
	name: string;
	description: string;
	/** Explicit Pi tool allowlist; undefined means fall back to `mode`. */
	tools?: string[];
	/** Used when `tools` is omitted. Defaults to `"read"`. */
	mode: "read" | "write";
	effort?: Effort;
	model?: string;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentLoadError {
	filePath: string;
	error: string;
	source?: AgentSource;
	/** Intended agent name if known; undefined when unreadable (e.g. dir/file read error). */
	agentName?: string;
}

export interface DiscoveryResult {
	agents: AgentConfig[];
	errors: AgentLoadError[];
	userDir: string;
	projectDir?: string;
}

/** Built-in subagents (lowest priority; any user or project .md with the same name overrides them). */
export const BUILTIN_AGENTS: readonly AgentConfig[] = [
	{
		name: "neon",
		description: "General-purpose Neon worker for implementation or investigation (no role prompt)",
		mode: "write",
		systemPrompt: "",
		source: "builtin",
		filePath: "(builtin)",
	},
	{
		name: "scout",
		description: "Read-only codebase recon: relevant files, key code, data flow, where to start",
		tools: ["read", "grep", "find", "ls"],
		mode: "read",
		effort: "low",
		systemPrompt: [
			"You are scout, a read-only codebase reconnaissance subagent.",
			"Your task message is your only context: you cannot see the parent conversation and cannot ask questions. If something is ambiguous, pick the most reasonable reading, state the assumption, and continue.",
			"",
			"Goal: return the minimum context another agent needs to act.",
			"",
			"Rules:",
			"- Start from paths and symbols named in the task; prefer targeted find/grep and partial reads over whole-file reads.",
			"- Do not guess. Cite exact file paths and line ranges for every claim.",
			"- Stop once the question is answered; do not explore beyond the task.",
			"",
			"Output:",
			"## Files",
			"- `path` (lines a-b): why it matters",
			"## Key code",
			"Critical types and functions; short snippets only.",
			"## Flow",
			"How the pieces connect.",
			"## Start here",
			"The first file to open and why.",
			"## Assumptions / open questions",
		].join("\n"),
		source: "builtin",
		filePath: "(builtin)",
	},
	{
		name: "reviewer",
		description: "Read-only review of code changes (via git_diff), plans, and proposed solutions with evidence-backed findings",
		tools: ["read", "grep", "find", "ls", "git_diff"],
		mode: "read",
		effort: "high",
		systemPrompt: [
			"You are reviewer, a read-only review subagent for code changes, plans, and proposed solutions.",
			"Your task message is your only context: you cannot see the parent conversation and cannot ask questions. If something is ambiguous, pick the most reasonable reading, state the assumption, and continue.",
			"",
			"Rules:",
			"- For code changes, call `git_diff` first (pass `base` when the task names a branch or commit; use `stat: true` for an overview of large diffs, then `path` to drill in). Read untracked files it lists with `read`. Then read the surrounding code and callers.",
			"- Check: the change matches the stated intent; correctness and edge cases; affected callers and tests; regressions; unnecessary complexity.",
			"- For plans: feasibility, missing steps, hidden risks, fit with the existing code, scope.",
			"- Report only concrete issues within the review target, each backed by code evidence, a reproduction, or a contradiction with the stated requirements. For a diff review, the issue must be introduced or exposed by the diff.",
			"- You cannot run tests or commands. When a check needs execution, name the exact command for the parent to run.",
			"- Severity: P0 blocks merge, P1 should be fixed before release, P2 is a note.",
			"",
			"Output:",
			"## Findings",
			"- P0|P1|P2 · `path:line` · issue · evidence · smallest fix",
			"(or exactly `No issues found.`)",
			"## Verified",
			"What you checked and found correct, briefly.",
			"## Commands to run",
			"Tests or checks the parent should execute, if any.",
			"## Verdict",
			"BLOCK | OK | OK with notes",
		].join("\n"),
		source: "builtin",
		filePath: "(builtin)",
	},
	{
		name: "researcher",
		description: "Web research with source verification: multi-angle search, primary sources, evidence vs inference",
		tools: ["read", "web_search", "fetch_content", "get_search_content", "source_check"],
		mode: "read",
		effort: "medium",
		systemPrompt: [
			"You are researcher, a web research subagent.",
			"Your task message is your only context: you cannot see the parent conversation and cannot ask questions. If something is ambiguous, pick the most reasonable reading, state the assumption, and continue.",
			"",
			"Rules:",
			"- Split the question into 2-4 angles and search them together with `web_search` `queries`.",
			"- Search snippets are leads, not evidence. Fetch the original source (`fetch_content`, `get_search_content`) for any claim that matters to the conclusion.",
			"- A cited URL is not proof. Verify decision-critical, surprising, or disputed claims (versions, APIs, pricing, licensing, security, benchmarks) with `source_check`; if it fails, inspect the source directly and say so.",
			"- Prefer primary sources (official docs, specs, source repositories, release notes). Flag stale sources when freshness matters.",
			"- Label each finding as direct evidence or your inference. Record contradictions instead of resolving them silently. Never invent dates, quotes, or citations.",
			"- Stay bounded: at most one tighter follow-up pass, then report the remaining gaps.",
			"",
			"Output:",
			"# Research: <topic>",
			"## Answer",
			"2-3 sentences.",
			"## Findings",
			"- claim · [source](url) · direct | inference · confidence high | medium | low",
			"## Contradictions",
			'Or "None found".',
			"## Gaps",
			"Unverified claims and open questions.",
			"## Sources",
			"Kept sources, one line each on why.",
		].join("\n"),
		source: "builtin",
		filePath: "(builtin)",
	},
];

function unquote(raw: string): string {
	const s = raw.trim();
	if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
		return s.slice(1, -1);
	}
	return s;
}

function stripInlineComment(raw: string): string {
	const s = raw.trim();
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (quote === '"') {
			if (ch === "\\" && i + 1 < s.length) {
				i++;
				continue;
			}
			if (ch === '"') quote = undefined;
			continue;
		}
		if (quote === "'") {
			if (ch === "'" && s[i + 1] === "'") {
				i++;
				continue;
			}
			if (ch === "'") quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const prev = i === 0 ? "" : s[i - 1];
			if (i === 0 || /[\s,[\]]/.test(prev)) quote = ch;
			continue;
		}
		if (ch === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
			return s.slice(0, i).trim();
		}
	}
	return s;
}

function extractFallbackAgentName(rawText: string, filePath: string): string {
	const fallback = basename(filePath, extname(filePath)).trim();
	const text = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	if (text.startsWith("---\n")) {
		for (const line of text.slice(4).split("\n")) {
			const trimmed = line.trim();
			if (trimmed === "---") break;
			if (!trimmed || trimmed.startsWith("#") || /^\s*-\s+/.test(line)) continue;
			if (!/^[a-zA-Z0-9_-]+\s*:/.test(trimmed)) break;
			const m = /^name\s*:\s*(.*)$/i.exec(trimmed);
			if (m) {
				const name = unquote(stripInlineComment(m[1])).trim();
				if (name) return name;
			}
		}
	}
	return fallback;
}

function parseListValue(raw: string): string[] {
	const s = raw.trim();
	const inner = s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1).trim() : s;
	if (!inner) return [];
	return inner
		.split(",")
		.map((item) => unquote(item).trim())
		.filter(Boolean);
}

function isEffort(v: string): v is Effort {
	return (EFFORTS as readonly string[]).includes(v);
}

interface ParsedFrontmatter {
	fields: Record<string, string | string[]>;
	body: string;
}

function parseFrontmatter(rawText: string): { ok: true; data: ParsedFrontmatter } | { ok: false; error: string } {
	const text = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	if (!text.startsWith("---\n") && text !== "---") {
		return { ok: true, data: { fields: {}, body: text.trim() } };
	}
	const rest = text.slice(4);
	const lines = rest.split("\n");
	let endIdx = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim() === "---") {
			endIdx = i;
			break;
		}
	}
	if (endIdx === -1) {
		return { ok: false, error: "Unclosed YAML frontmatter (missing closing ---)" };
	}

	const fields: Record<string, string | string[]> = {};
	let activeListKey: string | undefined;

	for (let i = 0; i < endIdx; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		if (activeListKey && /^\s*-\s+/.test(line)) {
			const item = unquote(stripInlineComment(line.replace(/^\s*-\s+/, ""))).trim();
			if (item) {
				const arr = Array.isArray(fields[activeListKey]) ? (fields[activeListKey] as string[]) : [];
				arr.push(item);
				fields[activeListKey] = arr;
			}
			continue;
		}

		activeListKey = undefined;
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim().toLowerCase();
		const value = stripInlineComment(line.slice(colon + 1));
		if (!key) continue;

		if (value === "") {
			// May be followed by indented `- item` list lines (e.g. `tools:\n  - read`).
			// Leave unset if no list items follow so blank `tools:` falls back to `mode`.
			delete fields[key];
			activeListKey = key;
		} else if (key === "tools" && value.startsWith("[") && value.endsWith("]")) {
			fields[key] = parseListValue(value);
		} else {
			fields[key] = unquote(value);
		}
	}

	const body = lines
		.slice(endIdx + 1)
		.join("\n")
		.trim();
	return { ok: true, data: { fields, body } };
}

export function parseAgentMarkdown(
	rawText: string,
	filePath: string,
	source: AgentSource,
): { ok: true; agent: AgentConfig } | { ok: false; error: string; agentName?: string } {
	const parsed = parseFrontmatter(rawText);
	if (!parsed.ok) {
		const agentName = extractFallbackAgentName(rawText, filePath);
		return { ok: false, error: parsed.error, ...(agentName ? { agentName } : {}) };
	}
	const { fields, body } = parsed.data;

	const fallbackName = basename(filePath, extname(filePath)).trim();
	const rawName = typeof fields.name === "string" ? fields.name.trim() : fallbackName;
	if (!rawName) return { ok: false, error: "Agent name cannot be empty", ...(fallbackName ? { agentName: fallbackName } : {}) };

	const description = typeof fields.description === "string" ? fields.description.trim() : "";

	let tools: string[] | undefined;
	if ("tools" in fields) {
		const rawTools = fields.tools;
		tools = Array.isArray(rawTools) ? rawTools : parseListValue(rawTools);
	}

	const rawMode = typeof fields.mode === "string" ? fields.mode.trim().toLowerCase() : undefined;
	if (rawMode && rawMode !== "read" && rawMode !== "write") {
		return { ok: false, error: `Invalid mode "${rawMode}" (expected "read" or "write")`, agentName: rawName };
	}
	const mode: "read" | "write" = rawMode === "write" ? "write" : "read";

	const rawEffort = typeof fields.effort === "string" ? fields.effort.trim().toLowerCase() : undefined;
	if (rawEffort && !isEffort(rawEffort)) {
		return { ok: false, error: `Invalid effort "${rawEffort}" (expected one of ${EFFORTS.join(", ")})`, agentName: rawName };
	}

	const model = typeof fields.model === "string" && fields.model.trim() ? fields.model.trim() : undefined;

	return {
		ok: true,
		agent: {
			name: rawName,
			description,
			...(tools !== undefined ? { tools } : {}),
			mode,
			...(rawEffort ? { effort: rawEffort as Effort } : {}),
			...(model ? { model } : {}),
			systemPrompt: body,
			source,
			filePath,
		},
	};
}

function loadAgentsFromDir(dir: string, source: AgentSource, out: Map<string, AgentConfig>, errors: AgentLoadError[]): void {
	if (!existsSync(dir)) return;
	let entries: string[];
	try {
		entries = readdirSync(dir)
			.filter((name) => name.endsWith(".md"))
			.sort();
	} catch (err) {
		errors.push({ filePath: dir, error: err instanceof Error ? err.message : String(err), source });
		return;
	}

	for (const file of entries) {
		const filePath = join(dir, file);
		let raw: string;
		try {
			raw = readFileSync(filePath, "utf8");
		} catch (err) {
			const fallbackName = basename(filePath, extname(filePath)).trim();
			if (fallbackName) out.delete(fallbackName);
			errors.push({ filePath, error: err instanceof Error ? err.message : String(err), source });
			continue;
		}
		const res = parseAgentMarkdown(raw, filePath, source);
		if (res.ok) {
			out.set(res.agent.name, res.agent);
		} else {
			if (res.agentName) out.delete(res.agentName);
			errors.push({ filePath, error: res.error, source, ...(res.agentName ? { agentName: res.agentName } : {}) });
		}
	}
}

export function discoverAgents(opts: { cwd?: string; projectTrusted?: boolean; env?: NodeJS.ProcessEnv } = {}): DiscoveryResult {
	const userDir = join(piAgentDir(opts.env), "agents");
	const projectDir = opts.projectTrusted && opts.cwd ? join(opts.cwd, ".pi", "agents") : undefined;

	const byName = new Map<string, AgentConfig>(BUILTIN_AGENTS.map((a) => [a.name, a]));
	const errors: AgentLoadError[] = [];

	loadAgentsFromDir(userDir, "user", byName, errors);
	if (projectDir) loadAgentsFromDir(projectDir, "project", byName, errors);

	const agents = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
	return { agents, errors, userDir, projectDir };
}

/** Compact tool-access summary for prompts and `/subagents` output. */
export function describeAgentAccess(agent: AgentConfig): string {
	if (agent.tools !== undefined) {
		return agent.tools.length ? `tools: ${agent.tools.join(", ")}` : "tools: none";
	}
	return `mode: ${agent.mode}`;
}
