// cli-search: Pi extension registering `claude_search`
// backed by isolated non-interactive print-mode invocations of the local `claude` CLI.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveExecutable } from "./cli.ts";
import { type CliSearchConfig, loadConfig } from "./config.ts";
import { debug, setDebug } from "./debug.ts";
import {
	DEFAULT_NUM_RESULTS,
	MAX_NUM_RESULTS,
	type RunSearchDeps,
	runCliSearch,
} from "./search.ts";

export const CLAUDE_SEARCH_TOOL = "claude_search";

const SEARCH_PARAMS = Type.Object({
	query: Type.String({ description: "Web search query to run." }),
	numResults: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: MAX_NUM_RESULTS,
			description: `Maximum number of search results to return (default ${DEFAULT_NUM_RESULTS}, max ${MAX_NUM_RESULTS}).`,
		}),
	),
	timeoutSec: Type.Optional(
		Type.Number({
			minimum: 1,
			description: "Optional wall-clock timeout in seconds (overrides cli-search.json timeoutSec).",
		}),
	),
});

const PROMPT_GUIDELINES = [
	"`claude_search` returns raw search results (titles, snippets, source URLs, and optional published dates) without a synthesized answer; synthesize findings yourself and cite the returned URLs.",
	`Use \`numResults\` (default ${DEFAULT_NUM_RESULTS}, max ${MAX_NUM_RESULTS}) to control result breadth, and call \`claude_search\` in parallel for independent search angles.`,
	"Returned snippets are excerpts only — fetch a source URL when you need exact full-page details.",
];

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
			"Run a non-interactive web search via the locally logged-in `claude` CLI (WebSearch only, isolated empty cwd, no MCP/hooks/user settings) and return raw search results (title, snippet, source URL, optional published date) plus a numbered Sources list.",
		promptSnippet: "Web search via logged-in claude CLI (raw search results with snippets and source URLs)",
		promptGuidelines: PROMPT_GUIDELINES,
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
