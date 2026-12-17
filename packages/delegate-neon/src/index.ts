// delegate-neon: Neon delegation engine (isolated agy + Pi tool bridge) used by the
// `subagent` extension, plus `/neon` for status, model refresh, and explicit
// `/neon install` / `/neon uninstall`. It registers no tool itself.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { inspectNeonAgy, installNeonAgy, uninstallNeonAgy } from "./agent-file.ts";
import { type AgyModel, type AgyModelsCache, fetchAgyModels, readAgyModelsCache, writeAgyModelsCache } from "./agy-models.ts";
import { resolveExecutable, runVersion } from "./cli.ts";
import { type ConfigSource, loadConfig, type NeonConfig, piAgentDir } from "./config.ts";
import { debug, setDebug } from "./debug.ts";

type AgyStatus = { state: "unknown" } | { state: "ok"; fetchedAt: number } | { state: "signed-out" } | { state: "error"; error: string };
type ExeAgyModelsCache = AgyModelsCache & { executable?: string };
const SUBAGENT_TOOL_NAME = "subagent";

export class NeonExtension {
	config!: NeonConfig;
	sources: ConfigSource[] = [];
	agyExe?: string;
	agyAvailable?: AgyModel[];
	agyStatus: AgyStatus = { state: "unknown" };
	cwd = process.cwd();
	private refreshing?: Promise<void>;

	get cachePath(): string {
		return join(piAgentDir(), "delegate-neon", "agy-models.json");
	}

	private clearCache(): void {
		try {
			rmSync(this.cachePath, { force: true });
		} catch (err) {
			debug("agy cache delete failed", String(err));
		}
	}

	loadConfig(ctx?: ExtensionContext): void {
		const { config, sources } = loadConfig({ cwd: ctx?.cwd ?? process.cwd(), projectTrusted: ctx?.isProjectTrusted() ?? false });
		this.config = config;
		this.sources = sources;
		setDebug(config.debug);
		const prevExe = this.agyExe;
		this.agyExe = config.enabled ? resolveExecutable(config.executable, ["agy", "antigravity"]) : undefined;
		if (this.agyExe !== prevExe) {
			this.agyAvailable = undefined;
			this.agyStatus = { state: "unknown" };
			this.refreshing = undefined;
			if (prevExe) this.clearCache();
		}
		if (this.agyExe && !this.agyAvailable && this.agyStatus.state !== "signed-out") {
			const cached = readAgyModelsCache(this.cachePath) as ExeAgyModelsCache | undefined;
			if (cached && cached.executable === this.agyExe) {
				this.agyAvailable = cached.models;
				this.agyStatus = { state: "ok", fetchedAt: cached.fetchedAt };
			}
		}
		debug("config", { config, sources, agyExe: this.agyExe });
	}

	/** agy's model list, fetched on first use. */
	async agyModelList(): Promise<AgyModel[] | undefined> {
		if (!this.agyAvailable) await this.refreshAgy();
		return this.agyAvailable;
	}

	/** Refresh the agy model list in the background. */
	refreshAgy(): Promise<void> {
		const exe = this.agyExe;
		if (!exe) {
			this.agyAvailable = undefined;
			this.agyStatus = { state: "unknown" };
			return Promise.resolve();
		}
		if (!this.refreshing) {
			const pending = fetchAgyModels(exe)
				.then((result) => {
					if (this.agyExe !== exe) return;
					if (result.ok) {
						const fetchedAt = Date.now();
						this.agyAvailable = result.models;
						this.agyStatus = { state: "ok", fetchedAt };
						try {
							const cache: ExeAgyModelsCache = { fetchedAt, models: result.models, executable: exe };
							writeAgyModelsCache(this.cachePath, cache);
						} catch (err) {
							debug("agy cache write failed", String(err));
						}
					} else if (result.signedOut) {
						this.agyAvailable = undefined;
						this.agyStatus = { state: "signed-out" };
						this.clearCache();
					} else {
						this.agyStatus = { state: "error", error: result.error };
					}
				})
				.finally(() => {
					if (this.refreshing === pending) this.refreshing = undefined;
				});
			this.refreshing = pending;
		}
		return this.refreshing;
	}

	async status(): Promise<string> {
		const lines: string[] = ["delegate-neon status"];
		lines.push(`config: ${this.sources.length ? this.sources.map((s) => (s.error ? `${s.path} (invalid: ${s.error})` : s.path)).join(", ") : "defaults"}`);

		const n = this.config;
		if (!n.enabled) {
			lines.push("neon: disabled");
			return lines.join("\n");
		}
		if (!this.agyExe) {
			lines.push(`agy: executable not found${n.executable ? ` (${n.executable})` : " on PATH"}; neon unavailable`);
			return lines.join("\n");
		}
		const version = await runVersion(this.agyExe);
		const s = this.agyStatus;
		const state =
			s.state === "ok" ? `models fetched ${new Date(s.fetchedAt).toLocaleString()}` : s.state === "signed-out" ? "not signed in" : s.state === "error" ? `model list failed: ${s.error}` : "model list not fetched yet";
		lines.push(`agy: ${this.agyExe} ${version ?? "(version unknown)"}, ${state}`);

		const install = inspectNeonAgy();
		if (install.mcpError) {
			lines.push(`agy integration: error (${install.mcpError})`);
		} else if (!install.shimExists) {
			lines.push(`agy integration: shim missing at ${install.shimPath}`);
		} else if (install.ready) {
			lines.push(`agy integration: installed (${install.mcpPath}, ${install.agentPath})`);
		} else {
			const missing = [!install.mcpInstalled && "mcp_config.json", !install.agentInstalled && "pi-neon-worker agent"].filter(Boolean).join(", ");
			lines.push(`agy integration: not installed (${missing}) — run /neon install`);
		}
		if (install.otherMcpServers.length) {
			lines.push(`other agy MCP servers (denied during delegation): ${install.otherMcpServers.join(", ")}`);
		}

		const model = this.agyAvailable?.find((m) => m.id === n.model);
		lines.push(
			this.agyStatus.state === "signed-out"
				? "neon: unavailable, agy is not signed in"
				: this.agyAvailable && !model
					? `neon: unavailable, agy does not offer ${n.model}`
					: `neon: ${n.model}, effort ${n.effort}, ${n.timeoutMin ? `limit ${n.timeoutMin} min` : "no time limit"}, Pi tools only`,
		);
		return lines.join("\n");
	}
}

const SHARED_NEON_KEY = Symbol.for("pi-extension.delegate-neon.shared");

/** Share one NeonExtension across sibling extensions loaded in the same Pi process. */
export function getSharedNeonExtension(): NeonExtension {
	const store = globalThis as Record<symbol, NeonExtension | undefined>;
	let shared = store[SHARED_NEON_KEY];
	if (!shared) {
		shared = new NeonExtension();
		shared.loadConfig();
		void shared.refreshAgy();
		store[SHARED_NEON_KEY] = shared;
	}
	return shared;
}

export default async function (pi: ExtensionAPI) {
	const neon = getSharedNeonExtension();
	let deactivatedSubagent = false;
	const syncSubagentTool = (wasAvailable: boolean) => {
		const shouldEnable = neon.config.enabled && !!neon.agyExe;
		const active = pi.getActiveTools();
		const hasTool = active.includes(SUBAGENT_TOOL_NAME);
		if (!shouldEnable && hasTool) {
			deactivatedSubagent = true;
			pi.setActiveTools(active.filter((t) => t !== SUBAGENT_TOOL_NAME));
		} else if (shouldEnable && !hasTool && (deactivatedSubagent || !wasAvailable)) {
			deactivatedSubagent = false;
			if (pi.getAllTools().some((t) => t.name === SUBAGENT_TOOL_NAME)) {
				pi.setActiveTools([...active, SUBAGENT_TOOL_NAME]);
			}
		}
	};

	pi.on("session_start", (_event, ctx) => {
		neon.cwd = ctx.cwd;
		neon.loadConfig(ctx);
	});

	pi.registerCommand("neon", {
		description: "delegate-neon status (`/neon install`, `/neon uninstall`, `/neon refresh`)",
		getArgumentCompletions: (prefix) =>
			["refresh", "install", "uninstall"].filter((s) => s.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const cmd = args.trim();
			if (cmd === "install") {
				const res = installNeonAgy();
				if (res.ok) {
					ctx.ui.notify(`delegate-neon installed in agy:\n  MCP: ${res.mcpPath}\n  Agent: ${res.agentPath}`, "info");
				} else {
					ctx.ui.notify(`delegate-neon install failed: ${res.error}`, "error");
				}
				return;
			}
			if (cmd === "uninstall") {
				const res = uninstallNeonAgy();
				if (res.ok) {
					const items = [res.removedMcp && "pi-neon MCP entry", res.removedAgent && "pi-neon-worker agent"].filter(Boolean);
					ctx.ui.notify(items.length ? `delegate-neon uninstalled: removed ${items.join(" and ")}.` : "delegate-neon was not installed in agy.", "info");
				} else {
					ctx.ui.notify(`delegate-neon uninstall failed: ${res.error}`, "error");
				}
				return;
			}
			if (cmd === "refresh") {
				const wasAvailable = neon.config.enabled && !!neon.agyExe;
				neon.cwd = ctx.cwd;
				neon.loadConfig(ctx);
				syncSubagentTool(wasAvailable);
				await neon.refreshAgy();
			}
			ctx.ui.notify(await neon.status(), "info");
		},
	});
}
