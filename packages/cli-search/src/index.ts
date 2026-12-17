// cli-search: Pi extension registering `claude_search` and `agy_search`
// backed by isolated non-interactive print-mode invocations of the local CLIs.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveExecutable } from "./cli.ts";
import { type CliSearchConfig, loadConfig } from "./config.ts";
import { debug, setDebug } from "./debug.ts";
import { type RunSearchDeps, runCliSearch, type SearchProvider } from "./search.ts";

export const CLAUDE_SEARCH_TOOL = "claude_search";
export const AGY_SEARCH_TOOL = "agy_search";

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
	let agyExe: string | undefined;
	const deactivatedByConfig = new Set<string>();

	const refresh = (ctx?: ExtensionContext) => {
		const loaded = loadConfig({
			cwd: ctx?.cwd ?? process.cwd(),
			projectTrusted: ctx?.isProjectTrusted() ?? false,
		});
		config = loaded.config;
		setDebug(config.debug);
		claudeExe = config.enabled ? resolveExecutable(config.claudeExecutable, ["claude"]) : undefined;
		agyExe = config.enabled ? resolveExecutable(config.agyExecutable, ["agy", "antigravity"]) : undefined;
		debug("config", { config, sources: loaded.sources, claudeExe, agyExe });
	};

	const syncToolActive = () => {
		const availability: [string, boolean][] = [
			[CLAUDE_SEARCH_TOOL, config.enabled && !!claudeExe],
			[AGY_SEARCH_TOOL, config.enabled && !!agyExe],
		];
		let active = pi.getActiveTools();
		let changed = false;
		for (const [name, available] of availability) {
			const has = active.includes(name);
			if (!available && has) {
				deactivatedByConfig.add(name);
				active = active.filter((t) => t !== name);
				changed = true;
			} else if (available && !has && deactivatedByConfig.has(name)) {
				deactivatedByConfig.delete(name);
				active = [...active, name];
				changed = true;
			}
		}
		if (changed) pi.setActiveTools(active);
	};

	refresh();

	const deps: RunSearchDeps = {
		config: () => config,
		executable: (provider: SearchProvider) => (provider === "claude" ? claudeExe : agyExe),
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
			const res = await runCliSearch(deps, "claude", params, signal);
			return { content: [{ type: "text", text: res.text }], details: res.details, isError: res.isError };
		},
	});

	pi.registerTool({
		name: AGY_SEARCH_TOOL,
		label: "Antigravity Web Search",
		description:
			"Run a non-interactive web search via the locally logged-in `agy` (Antigravity/Gemini) CLI (search_web allowed, file/command/browser/MCP tools denied, isolated empty cwd) and return a concise answer with source URLs.",
		promptSnippet: "Web search via logged-in agy CLI (concise answer + source URLs)",
		parameters: SEARCH_PARAMS,
		executionMode: "parallel",
		async execute(_id, params, signal) {
			const res = await runCliSearch(deps, "agy", params, signal);
			return { content: [{ type: "text", text: res.text }], details: res.details, isError: res.isError };
		},
	});

	pi.on("session_start", (_event, ctx) => {
		refresh(ctx);
		syncToolActive();
	});
}
