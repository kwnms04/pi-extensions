// subagent: Pi extension that runs markdown-defined subagents (single or parallel)
// through delegate-neon's isolated agy + Pi MCP bridge.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type DelegateDeps,
	EFFORTS,
	getSharedNeonExtension,
	inspectNeonAgy,
	installNeonAgy,
	type NeonExtension,
	piToolHost,
	resolveShimPath,
} from "delegate-neon/engine";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { type AgentConfig, describeAgentAccess, discoverAgents } from "./agents.ts";
import {
	MAX_PARALLEL_TASKS,
	runSubagents,
	SUBAGENT_TOOL_NAME,
	type SubagentRunDetails,
} from "./runner.ts";

const EFFORT_SCHEMA = Type.Union(
	EFFORTS.map((e) => Type.Literal(e)),
	{ description: "Thinking level. REQUIRED for every run (single: top-level; parallel: each task)." },
);

const TASK_ITEM_SCHEMA = Type.Object({
	agent: Type.String({ description: "Subagent name from .pi/agents/*.md or ~/.pi/agent/agents/*.md." }),
	task: Type.String({ description: "Complete, self-contained instructions for this subagent." }),
	thread: Type.Optional(Type.String({ description: "Previous thread id to continue that subagent conversation." })),
	effort: Type.Optional(EFFORT_SCHEMA),
});

const SUBAGENT_PARAMS = Type.Object({
	agent: Type.Optional(Type.String({ description: "Subagent name for a single run." })),
	task: Type.Optional(Type.String({ description: "Complete, self-contained instructions for a single run." })),
	thread: Type.Optional(Type.String({ description: "Thread id from an earlier run, to continue that conversation." })),
	effort: Type.Optional(EFFORT_SCHEMA),
	tasks: Type.Optional(
		Type.Array(TASK_ITEM_SCHEMA, {
			minItems: 1,
			maxItems: MAX_PARALLEL_TASKS,
			description: `Run up to ${MAX_PARALLEL_TASKS} subagents concurrently (e.g. parallel investigation or review).`,
		}),
	),
});

const GUIDELINES = [
	"Delegate implementation to the `subagent` tool by default. Do the work yourself only when it is trivial and cheaper than writing the task (a one-line fix, a rename).",
	'Use agent "neon" for general implementation or investigation with all Pi tools; pick a role-specific agent from the catalog when one fits. Run single via `agent` + `task`, or parallel fan-out via `tasks`.',
	"Subagents do not see this conversation or project rule files automatically. Give each a self-contained task with the goal, relevant file paths, project rules/constraints, and completion criteria.",
	"Use parallel `tasks` for independent read-only investigations or multi-angle reviews; avoid running multiple write-capable subagents on overlapping files simultaneously.",
	"Pass the returned `thread` id to continue the same subagent conversation; leave it out for unrelated work. After a write-capable subagent finishes, verify the changed files or run tests before reporting done: the report is a claim, the file list and command results are what the bridge observed.",
];

/** Locate delegate-neon's standalone `mcp-shim.mjs` so both extensions share one agy MCP registration. */
export function resolveDelegateNeonShim(fromUrl: string = import.meta.url): string {
	try {
		const req = createRequire(fromUrl);
		const pkgJson = req.resolve("delegate-neon/package.json");
		const srcShim = join(dirname(pkgJson), "src", "mcp-shim.mjs");
		if (existsSync(srcShim)) return srcShim;
		return join(dirname(pkgJson), "bundle", "mcp-shim.js");
	} catch {}
	const here = dirname(fileURLToPath(fromUrl));
	const sibling = join(here, "..", "..", "delegate-neon", "src", "mcp-shim.mjs");
	if (existsSync(sibling) || existsSync(join(here, "..", "..", "delegate-neon", "package.json"))) {
		return sibling;
	}
	return resolveShimPath(fromUrl);
}

export function formatAgentCatalog(agents: readonly AgentConfig[]): string {
	if (!agents.length) {
		return "No subagent definitions found yet. Add markdown files in `.pi/agents/*.md` (trusted projects) or `~/.pi/agent/agents/*.md`.";
	}
	const lines = ["Available subagents for the `subagent` tool:"];
	for (const a of agents) {
		const meta = [describeAgentAccess(a), a.effort ? `effort: ${a.effort}` : "", a.model ? `model: ${a.model}` : ""]
			.filter(Boolean)
			.join(", ");
		const desc = a.description ? `: ${a.description}` : "";
		lines.push(`- ${a.name} [${a.source}] (${meta})${desc}`);
	}
	return lines.join("\n");
}

function formatStatus(ctx: ExtensionContext, neon: NeonExtension, shimPath: string): string {
	const discovery = discoverAgents({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
	const lines = ["subagent status (Neon backend)"];
	lines.push(`user agents dir: ${discovery.userDir}`);
	lines.push(
		discovery.projectDir
			? `project agents dir: ${discovery.projectDir}`
			: `project agents dir: skipped (project not trusted)`,
	);

	if (discovery.agents.length) {
		lines.push(`agents (${discovery.agents.length}):`);
		for (const a of discovery.agents) {
			const meta = [describeAgentAccess(a), a.effort ? `effort: ${a.effort}` : "", a.model ? `model: ${a.model}` : ""]
				.filter(Boolean)
				.join(", ");
			lines.push(`  - ${a.name} [${a.source}] (${meta})${a.description ? ` — ${a.description}` : ""}`);
		}
	} else {
		lines.push("agents: none found");
	}

	if (discovery.errors.length) {
		lines.push(`agent file errors (${discovery.errors.length}):`);
		for (const e of discovery.errors) lines.push(`  - ${e.filePath}: ${e.error}`);
	}

	if (!neon.config.enabled) {
		lines.push("neon backend: disabled in neon.json");
	} else if (!neon.agyExe) {
		lines.push("neon backend: agy executable not found on PATH");
	} else {
		const install = inspectNeonAgy({ shimPath });
		if (install.mcpError) {
			lines.push(`agy integration: error (${install.mcpError})`);
		} else if (!install.shimExists) {
			lines.push(`agy integration: shim missing at ${install.shimPath}`);
		} else if (install.ready) {
			lines.push(`agy integration: ready (${neon.config.model}, default effort ${neon.config.effort})`);
		} else {
			lines.push("agy integration: not installed — run /subagents install (or /neon install)");
		}
	}

	return lines.join("\n");
}

export default async function (pi: ExtensionAPI) {
	const neon = getSharedNeonExtension();
	const shimPath = resolveDelegateNeonShim();

	const deps: DelegateDeps = {
		config: () => neon.config,
		executable: () => neon.agyExe,
		models: () => neon.agyModelList(),
		cwd: () => neon.cwd,
		shimPath,
	};

	let deactivatedByConfig = false;
	const syncToolActive = () => {
		const shouldEnable = neon.config.enabled && !!neon.agyExe;
		const active = pi.getActiveTools();
		const hasTool = active.includes(SUBAGENT_TOOL_NAME);
		if (!shouldEnable && hasTool) {
			deactivatedByConfig = true;
			pi.setActiveTools(active.filter((t) => t !== SUBAGENT_TOOL_NAME));
		} else if (shouldEnable && !hasTool && deactivatedByConfig) {
			deactivatedByConfig = false;
			pi.setActiveTools([...active, SUBAGENT_TOOL_NAME]);
		}
	};

	pi.registerTool({
		name: SUBAGENT_TOOL_NAME,
		label: "Neon Subagent",
		description:
			"Run one or multiple markdown-defined subagents (from .pi/agents/*.md or ~/.pi/agent/agents/*.md) on Gemini Neon via delegate-neon's isolated Pi tool bridge. Supports per-agent tool allowlists, thread resumption, and parallel fan-out.",
		promptSnippet: "Run single or parallel markdown-defined subagents on Gemini Neon (isolated, per-agent Pi tools)",
		promptGuidelines: GUIDELINES,
		parameters: SUBAGENT_PARAMS,
		executionMode: "parallel",
		async execute(_id, params, signal, onUpdate, ctx) {
			const { agents } = discoverAgents({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
			const r = await runSubagents({
				params,
				agents,
				deps: { ...deps, cwd: () => ctx.cwd },
				host: piToolHost(ctx),
				signal,
				onProgress: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} as SubagentRunDetails }),
			});
			return { content: [{ type: "text", text: r.text }], details: r.details, isError: r.isError };
		},
	});

	pi.on("session_start", (_event, ctx) => {
		neon.cwd = ctx.cwd;
		neon.loadConfig(ctx);
		syncToolActive();
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!neon.config.enabled || !neon.agyExe) return;
		if (!pi.getActiveTools().includes(SUBAGENT_TOOL_NAME)) return;
		const { agents } = discoverAgents({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
		const catalog = formatAgentCatalog(agents);
		return { systemPrompt: `${event.systemPrompt}\n\n${catalog}` };
	});

	pi.registerCommand("subagents", {
		description: "List Neon subagents and status (`/subagents refresh`, `/subagents install`)",
		getArgumentCompletions: (prefix) =>
			["refresh", "install"].filter((s) => s.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			neon.cwd = ctx.cwd;
			const cmd = args.trim();
			if (cmd === "install") {
				const res = installNeonAgy({ shimPath });
				if (res.ok) {
					ctx.ui.notify(`delegate-neon integration installed for subagents:\n  MCP: ${res.mcpPath}\n  Agent: ${res.agentPath}`, "info");
				} else {
					ctx.ui.notify(`subagent install failed: ${res.error}`, "error");
				}
				return;
			}
			if (cmd === "refresh") {
				neon.loadConfig(ctx);
				syncToolActive();
				await neon.refreshAgy();
			}
			ctx.ui.notify(formatStatus(ctx, neon, shimPath), "info");
		},
	});
}
