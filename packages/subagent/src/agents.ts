// Discover and parse markdown subagent definitions from:
// - the built-in `neon` agent (lowest priority, can be overridden by a file)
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
}

export interface DiscoveryResult {
	agents: AgentConfig[];
	errors: AgentLoadError[];
	userDir: string;
	projectDir?: string;
}

/** General-purpose worker that replaces the former `delegate_neon` tool: no role prompt, all Pi tools. */
export const BUILTIN_AGENTS: readonly AgentConfig[] = [
	{
		name: "neon",
		description: "General-purpose Neon worker for implementation or investigation (no role prompt)",
		mode: "write",
		systemPrompt: "",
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
			const item = unquote(line.replace(/^\s*-\s+/, "")).trim();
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
		const value = line.slice(colon + 1).trim();
		if (!key) continue;

		if (value === "") {
			// May be followed by indented `- item` list lines (e.g. `tools:\n  - read`)
			activeListKey = key;
			fields[key] = [];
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
): { ok: true; agent: AgentConfig } | { ok: false; error: string } {
	const parsed = parseFrontmatter(rawText);
	if (!parsed.ok) return parsed;
	const { fields, body } = parsed.data;

	const fallbackName = basename(filePath, extname(filePath)).trim();
	const rawName = typeof fields.name === "string" ? fields.name.trim() : fallbackName;
	if (!rawName) return { ok: false, error: "Agent name cannot be empty" };

	const description = typeof fields.description === "string" ? fields.description.trim() : "";

	let tools: string[] | undefined;
	if ("tools" in fields) {
		const rawTools = fields.tools;
		tools = Array.isArray(rawTools) ? rawTools : parseListValue(rawTools);
	}

	const rawMode = typeof fields.mode === "string" ? fields.mode.trim().toLowerCase() : undefined;
	if (rawMode && rawMode !== "read" && rawMode !== "write") {
		return { ok: false, error: `Invalid mode "${rawMode}" (expected "read" or "write")` };
	}
	const mode: "read" | "write" = rawMode === "write" ? "write" : "read";

	const rawEffort = typeof fields.effort === "string" ? fields.effort.trim().toLowerCase() : undefined;
	if (rawEffort && !isEffort(rawEffort)) {
		return { ok: false, error: `Invalid effort "${rawEffort}" (expected one of ${EFFORTS.join(", ")})` };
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
		errors.push({ filePath: dir, error: err instanceof Error ? err.message : String(err) });
		return;
	}

	for (const file of entries) {
		const filePath = join(dir, file);
		let raw: string;
		try {
			raw = readFileSync(filePath, "utf8");
		} catch (err) {
			errors.push({ filePath, error: err instanceof Error ? err.message : String(err) });
			continue;
		}
		const res = parseAgentMarkdown(raw, filePath, source);
		if (res.ok) out.set(res.agent.name, res.agent);
		else errors.push({ filePath, error: res.error });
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
