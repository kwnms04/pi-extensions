// cli-search: Pi extension registering `claude_search`
// backed by isolated non-interactive print-mode invocations of the local `claude` CLI.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveExecutable } from "./cli.ts";
import { type CliSearchConfig, loadConfig } from "./config.ts";
import { debug, setDebug } from "./debug.ts";
import { type RunSearchDeps, runCliSearch } from "./search.ts";

export const CLAUDE_SEARCH_TOOL = "claude_search";

const SEARCH_PARAMS = Type.Object({
	query: Type.String({ description: "Web search query or question to answer using current web results." }),
	timeoutSec: Type.Optional(
		Type.Number({
			minimum: 1,
			description: "Optional wall-clock timeout in seconds (overrides cli-search.json timeoutSec).",
		}),
	),
});

export default async function (pi: ExtensionAPI) {
	let config: CliSearchConfig = loadConfig().config;
	let claudeExe: string | undefined;
	const deactivatedByConfig = new Set<string>();

	const refresh = (ctx?: ExtensionContext) => {
		const loaded = loadConfig({
			cwd: ctx?.cwd ?? process.cwd(),
			projectTrusted: ctx?.isProjectTrusted() ?? false,
		});
		config = loaded.config;
		setDebug(config.debug);
		claudeExe = config.enabled ? resolveExecutable(config.claudeExecutable, ["claude"]) : undefined;
		debug("config", { config, sources: loaded.sources, claudeExe });
	};

	const syncToolActive = () => {
		const available = config.enabled && !!claudeExe;
		let active = pi.getActiveTools();
		const has = active.includes(CLAUDE_SEARCH_TOOL);
		if (!available && has) {
			deactivatedByConfig.add(CLAUDE_SEARCH_TOOL);
			active = active.filter((t) => t !== CLAUDE_SEARCH_TOOL);
			pi.setActiveTools(active);
		} else if (available && !has && deactivatedByConfig.has(CLAUDE_SEARCH_TOOL)) {
			deactivatedByConfig.delete(CLAUDE_SEARCH_TOOL);
			pi.setActiveTools([...active, CLAUDE_SEARCH_TOOL]);
		}
	};

	refresh();

	const deps: RunSearchDeps = {
		config: () => config,
		executable: () => claudeExe,
	};

	pi.registerTool({
		name: CLAUDE_SEARCH_TOOL,
		label: "Claude Web Search",
		description:
			"Run a non-interactive web search via the locally logged-in `claude` CLI (WebSearch only, isolated empty cwd, no MCP/hooks/user settings) and return a concise answer with source URLs.",
		promptSnippet: "Web search via logged-in claude CLI (concise answer + source URLs)",
		parameters: SEARCH_PARAMS,
		executionMode: "parallel",
		async execute(_id, params, signal) {
			const res = await runCliSearch(deps, params, signal);
			return { content: [{ type: "text", text: res.text }], details: res.details, isError: res.isError };
		},
	});

	pi.on("session_start", (_event, ctx) => {
		refresh(ctx);
		syncToolActive();
	});
}
