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
import { Type } from "typebox";
import {
	type AgentConfig,
	type AgentLoadError,
	type AgentSource,
	type DiscoveryResult,
	describeAgentAccess,
	discoverAgents,
} from "./agents.ts";
import { GIT_DIFF_PARAMS, GIT_DIFF_TOOL_NAME, runGitDiff } from "./git-diff.ts";
import { BackgroundJobManager, type RunSubagentsFn } from "./jobs.ts";
import {
	MAX_PARALLEL_TASKS,
	runSubagents,
	SUBAGENT_STOP_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
	type SubagentParams,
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
	background: Type.Optional(
		Type.Boolean({
			description: "Run in the background, return a job id immediately, and deliver the result later as a message.",
		}),
	),
});

const SUBAGENT_STOP_PARAMS = Type.Object({
	id: Type.String({ description: "Background subagent job id to stop (e.g. sa1)." }),
});

const SUBAGENT_TOOLS = [SUBAGENT_TOOL_NAME, SUBAGENT_STOP_TOOL_NAME] as const;

const GUIDELINES = [
	"Delegate implementation to the `subagent` tool by default. Do the work yourself only when it is trivial and cheaper than writing the task (a one-line fix, a rename).",
	'Use agent "neon" for implementation or general work with all Pi tools; use "scout" for read-only code recon, "reviewer" for read-only review of changes (it reads the diff itself via git_diff) or plans, and "researcher" for web research; prefer a matching custom agent from the catalog. Run single via `agent` + `task`, or parallel fan-out via `tasks`.',
	"Subagents do not see this conversation or project rule files automatically. Give each a self-contained task with the goal, relevant file paths, project rules/constraints, and completion criteria.",
	"Use parallel `tasks` for independent read-only investigations or multi-angle reviews; avoid running multiple write-capable subagents on overlapping files simultaneously.",
	"Pass the returned `thread` id to continue the same subagent conversation; leave it out for unrelated work. After a write-capable subagent finishes, verify the changed files or run tests before reporting done: the report is a claim, the file list and command results are what the bridge observed.",
	"Set `background: true` for long-running work (implementation, large reviews or research) so you can keep working or talking with the user; the result arrives automatically as a message, so never poll or wait for it. Do not edit files a running background writer may touch.",
];

const SOURCE_RANK: Record<AgentSource, number> = { builtin: 0, user: 1, project: 2 };

/** Return agent load errors that block any agent requested in `params`. */
export function findBlockingAgentErrors(
	params: SubagentParams,
	discovery: Pick<DiscoveryResult, "agents" | "errors">,
): AgentLoadError[] {
	if (!discovery.errors.length) return [];
	const requested = new Set<string>();
	if (params.agent?.trim()) requested.add(params.agent.trim());
	if (Array.isArray(params.tasks)) {
		for (const item of params.tasks) {
			if (item.agent?.trim()) requested.add(item.agent.trim());
		}
	}
	if (!requested.size) return [];

	const byName = new Map(discovery.agents.map((a) => [a.name, a]));
	return discovery.errors.filter((err) => {
		const errRank = err.source ? SOURCE_RANK[err.source] : SOURCE_RANK.project;
		if (!err.agentName) {
			for (const name of requested) {
				const loaded = byName.get(name);
				if (!loaded || SOURCE_RANK[loaded.source] <= errRank) return true;
			}
			return false;
		}
		if (!requested.has(err.agentName)) return false;
		const loaded = byName.get(err.agentName);
		return !loaded || SOURCE_RANK[loaded.source] <= errRank;
	});
}

function formatAgentMeta(agent: AgentConfig): string {
	return [
		describeAgentAccess(agent),
		agent.effort ? `effort: ${agent.effort}` : "",
		agent.model ? `model: ${agent.model}` : "",
	]
		.filter(Boolean)
		.join(", ");
}

export function formatAgentCatalog(agents: readonly AgentConfig[], errors?: readonly AgentLoadError[]): string {
	const lines: string[] = [];
	if (!agents.length) {
		lines.push(
			"No subagent definitions found yet. Add markdown files in `.pi/agents/*.md` (trusted projects) or `~/.pi/agent/agents/*.md`.",
		);
	} else {
		lines.push("Available subagents for the `subagent` tool:");
		for (const a of agents) {
			const desc = a.description ? `: ${a.description}` : "";
			lines.push(`- ${a.name} [${a.source}] (${formatAgentMeta(a)})${desc}`);
		}
	}
	if (errors?.length) {
		lines.push("Broken subagent definitions (fix before using):");
		for (const e of errors) lines.push(`- ${e.filePath}: ${e.error}`);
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
			lines.push(`  - ${a.name} [${a.source}] (${formatAgentMeta(a)})${a.description ? ` — ${a.description}` : ""}`);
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

export async function registerSubagentExtension(pi: ExtensionAPI, opts?: { runFn?: RunSubagentsFn }) {
	const neon = getSharedNeonExtension();
	const shimPath = resolveShimPath();
	const runFn = opts?.runFn ?? runSubagents;
	const jobs = new BackgroundJobManager({
		sendMessage: (message, options) => pi.sendMessage(message, options),
		runFn,
	});

	const deps: DelegateDeps = {
		config: () => neon.config,
		executable: () => neon.agyExe,
		models: () => neon.agyModelList(),
		cwd: () => neon.cwd,
		shimPath,
	};

	const syncToolActive = (wasAvailable: boolean) => {
		const shouldEnable = neon.config.enabled && !!neon.agyExe;
		const active = pi.getActiveTools();
		if (!shouldEnable) {
			const next = active.filter((t) => !(SUBAGENT_TOOLS as readonly string[]).includes(t));
			if (next.length !== active.length) pi.setActiveTools(next);
		} else if (!wasAvailable) {
			const missing = SUBAGENT_TOOLS.filter((t) => !active.includes(t));
			if (missing.length) pi.setActiveTools([...active, ...missing]);
		}
	};

	pi.registerTool({
		name: GIT_DIFF_TOOL_NAME,
		label: "Git Diff",
		description:
			"Read-only git diff of the working tree against a base ref (default HEAD), plus untracked files. Use `stat: true` for an overview of large diffs and `path` to narrow to a file or directory.",
		parameters: GIT_DIFF_PARAMS,
		exposure: "deferred",
		annotations: { readOnlyHint: true },
		executionMode: "parallel",
		async execute(_id, params, signal, _onUpdate, ctx) {
			const res = await runGitDiff({
				cwd: ctx.cwd,
				base: params.base,
				path: params.path,
				stat: params.stat,
				signal,
			});
			return {
				content: [{ type: "text", text: res.text }],
				details: { base: params.base ?? "HEAD", path: params.path, stat: !!params.stat },
				isError: res.isError,
			};
		},
	});

	pi.registerTool({
		name: SUBAGENT_TOOL_NAME,
		label: "Neon Subagent",
		description:
			"Run one or multiple markdown-defined subagents (from .pi/agents/*.md or ~/.pi/agent/agents/*.md) on Gemini Neon via delegate-neon's isolated Pi tool bridge. Supports per-agent tool allowlists, thread resumption, parallel fan-out, and opt-in background execution.",
		promptSnippet: "Run single or parallel markdown-defined subagents on Gemini Neon (isolated, per-agent Pi tools)",
		promptGuidelines: GUIDELINES,
		parameters: SUBAGENT_PARAMS,
		executionMode: "parallel",
		async execute(_id, params, signal, onUpdate, ctx) {
			jobs.setContext(ctx);
			const discovery = discoverAgents({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
			const blocking = findBlockingAgentErrors(params, discovery);
			if (blocking.length) {
				const detail = blocking.map((e) => `- ${e.filePath}: ${e.error}`).join("\n");
				return {
					content: [{ type: "text", text: `subagent error: Failed to load agent definition:\n${detail}` }],
					details: { mode: params.tasks ? "parallel" : "single", runs: [], elapsedMs: 0 } as SubagentRunDetails,
					isError: true,
				};
			}
			const startCwd = ctx.cwd;
			const runDeps: DelegateDeps = { ...deps, cwd: () => startCwd };
			if (params.background) {
				const started = jobs.start({
					params,
					agents: discovery.agents,
					deps: runDeps,
					host: piToolHost(ctx),
					ctx,
				});
				return {
					content: [{ type: "text", text: started.text }],
					details: started.details,
					isError: !started.ok,
				};
			}
			const r = await runFn({
				params,
				agents: discovery.agents,
				deps: runDeps,
				host: piToolHost(ctx),
				signal,
				onProgress: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} as SubagentRunDetails }),
			});
			return { content: [{ type: "text", text: r.text }], details: r.details, isError: r.isError };
		},
	});

	pi.registerTool({
		name: SUBAGENT_STOP_TOOL_NAME,
		label: "Stop Subagent Job",
		description: "Abort a running background subagent job by id.",
		promptSnippet: "Abort a running background subagent job by id",
		parameters: SUBAGENT_STOP_PARAMS,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			jobs.setContext(ctx);
			const res = jobs.stop(params.id);
			return {
				content: [{ type: "text", text: res.message }],
				details: { jobId: params.id.trim(), stopped: res.ok },
				isError: !res.ok,
			};
		},
	});

	pi.on("session_start", (_event, ctx) => {
		const wasAvailable = neon.config.enabled && !!neon.agyExe;
		neon.cwd = ctx.cwd;
		neon.loadConfig(ctx);
		jobs.setContext(ctx);
		syncToolActive(wasAvailable);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		jobs.setContext(ctx);
		jobs.stopAll();
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!neon.config.enabled || !neon.agyExe) return;
		if (!pi.getActiveTools().includes(SUBAGENT_TOOL_NAME)) return;
		const { agents, errors } = discoverAgents({ cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
		const catalog = formatAgentCatalog(agents, errors);
		return { systemPrompt: `${event.systemPrompt}\n\n${catalog}` };
	});

	pi.registerCommand("subagents", {
		description: "List Neon subagents and status (`/subagents refresh`, `/subagents install`, `/subagents jobs`, `/subagents stop <id>`)",
		getArgumentCompletions: (prefix) => {
			if (prefix.startsWith("stop ")) {
				const idPrefix = prefix.slice("stop ".length);
				return jobs
					.running()
					.filter((j) => j.id.startsWith(idPrefix))
					.map((j) => ({ value: `stop ${j.id}`, label: `stop ${j.id} (${j.agents.join(", ")})` }));
			}
			return ["refresh", "install", "jobs", "stop"]
				.filter((s) => s.startsWith(prefix))
				.map((value) => ({ value, label: value }));
		},
		handler: async (args, ctx) => {
			neon.cwd = ctx.cwd;
			jobs.setContext(ctx);
			const cmd = args.trim();
			if (cmd === "jobs") {
				ctx.ui.notify(jobs.formatList(), "info");
				return;
			}
			if (cmd === "stop" || cmd.startsWith("stop ")) {
				const id = cmd.slice("stop".length).trim();
				if (!id) {
					const running = jobs.running().map((j) => j.id);
					const hint = running.length ? ` Running: ${running.join(", ")}.` : " No running background jobs.";
					ctx.ui.notify(`Usage: /subagents stop <id>.${hint}`, "warning");
					return;
				}
				const res = jobs.stop(id);
				ctx.ui.notify(res.message, res.ok ? "info" : "error");
				return;
			}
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
				const wasAvailable = neon.config.enabled && !!neon.agyExe;
				neon.loadConfig(ctx);
				syncToolActive(wasAvailable);
				await neon.refreshAgy();
			}
			ctx.ui.notify(formatStatus(ctx, neon, shimPath), "info");
		},
	});
}

export default async function (pi: ExtensionAPI) {
	await registerSubagentExtension(pi);
}
