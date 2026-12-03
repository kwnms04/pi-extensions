// pi-bridge: one Pi provider (`bridge`) over the logged-in claude and agy CLIs.
import { type AssistantMessageEventStream, createProvider, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { type AgyModel, fetchAgyModels, readAgyModelsCache, writeAgyModelsCache } from "./agy-models.ts";
import { claudeAuthStatus, hasClaudeCredentials, resolveExecutable, runVersion } from "./cli.ts";
import { type BridgeConfig, type ConfigSource, loadConfig, piAgentDir } from "./config.ts";
import { debug, setDebug } from "./debug.ts";
import { ClaudeEngine } from "./claude/engine.ts";
import { agyModels, BRIDGE_API, claudeModels, engineFor, PROVIDER_ID } from "./models.ts";
import type { EngineSession } from "./session-plan.ts";
import { errorStream } from "./stream-util.ts";

export const SESSION_ENTRY = "pi-bridge";

/** Persisted per Pi session as a custom entry. */
export interface PersistedState {
	piSessionId: string;
	claude?: EngineSession;
}

type AgyStatus = { state: "unknown" } | { state: "ok"; fetchedAt: number } | { state: "signed-out" } | { state: "error"; error: string };

export class Bridge {
	config!: BridgeConfig;
	sources: ConfigSource[] = [];
	claudeExe?: string;
	agyExe?: string;
	agyAvailable?: AgyModel[];
	agyStatus: AgyStatus = { state: "unknown" };
	cwd = process.cwd();
	piSessionId?: string;
	/** Engine session changed since the last persisted entry. */
	dirty = false;
	readonly claude: ClaudeEngine;
	private refreshing?: Promise<void>;

	constructor(private pi: ExtensionAPI) {
		this.claude = new ClaudeEngine({
			config: () => this.config,
			executable: () => this.claudeExe,
			cwd: () => this.cwd,
			onSession: () => {
				this.dirty = true;
			},
		});
	}

	get cachePath(): string {
		return join(piAgentDir(), "bridge", "agy-models.json");
	}

	loadConfig(ctx?: ExtensionContext): void {
		const { config, sources } = loadConfig({ cwd: ctx?.cwd ?? process.cwd(), projectTrusted: ctx?.isProjectTrusted() ?? false });
		this.config = config;
		this.sources = sources;
		setDebug(config.debug);
		this.claudeExe = config.claude.enabled ? resolveExecutable(config.claude.executable, ["claude"]) : undefined;
		this.agyExe = config.agy.enabled ? resolveExecutable(config.agy.executable, ["agy", "antigravity"]) : undefined;
		if (!this.agyAvailable) {
			const cached = readAgyModelsCache(this.cachePath);
			if (cached) {
				this.agyAvailable = cached.models;
				this.agyStatus = { state: "ok", fetchedAt: cached.fetchedAt };
			}
		}
		debug("config", { config, sources, claudeExe: this.claudeExe, agyExe: this.agyExe });
	}

	claudeReady(): boolean {
		return !!this.claudeExe && hasClaudeCredentials();
	}

	agyReady(): boolean {
		return !!this.agyExe && this.agyStatus.state !== "signed-out" && !!this.agyAvailable?.length;
	}

	models() {
		return [...(this.claudeReady() ? claudeModels() : []), ...(this.agyReady() ? agyModels(this.agyAvailable!) : [])];
	}

	register(trigger: string): void {
		const models = this.models().map((m) => ({ ...m, api: BRIDGE_API, baseUrl: BRIDGE_API, provider: PROVIDER_ID }));
		const source = [this.claudeReady() && "Claude Code login", this.agyReady() && "Antigravity login"].filter(Boolean).join(" + ") || undefined;
		const streamSimple = (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => this.stream(model, context, options);
		const provider = createProvider({
			id: PROVIDER_ID,
			name: "Pi Bridge",
			baseUrl: BRIDGE_API,
			auth: {
				apiKey: {
					name: "Claude Code / Antigravity CLI login",
					check: async () => (source ? { type: "api_key" as const, source } : undefined),
					resolve: async () => (source ? { auth: { apiKey: "not-used" }, source } : undefined),
				},
			},
			models,
			api: { stream: streamSimple, streamSimple },
		});
		this.pi.registerProvider(provider);
		debug("register", trigger, models.map((m) => m.id));
	}

	/** Refresh the agy model list in the background; re-registers when it changes. */
	refreshAgy(): Promise<void> {
		if (!this.agyExe) return Promise.resolve();
		this.refreshing ??= fetchAgyModels(this.agyExe)
			.then((result) => {
				if (result.ok) {
					const fetchedAt = Date.now();
					const changed = JSON.stringify(result.models) !== JSON.stringify(this.agyAvailable);
					this.agyAvailable = result.models;
					this.agyStatus = { state: "ok", fetchedAt };
					try {
						writeAgyModelsCache(this.cachePath, { fetchedAt, models: result.models });
					} catch (err) {
						debug("agy cache write failed", String(err));
					}
					if (changed) this.register("agy-refresh");
				} else {
					const wasReady = this.agyReady();
					this.agyStatus = result.signedOut ? { state: "signed-out" } : { state: "error", error: result.error };
					if (wasReady !== this.agyReady()) this.register("agy-refresh");
				}
			})
			.finally(() => {
				this.refreshing = undefined;
			});
		return this.refreshing;
	}

	stream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const engine = engineFor(model.id);
		if (engine === "claude") return this.claude.stream(model, context, options);
		return errorStream(model, `pi-bridge: the ${engine} engine is not implemented yet.`);
	}

	/** Restore engine sessions from the latest bridge entry on the current branch. */
	restore(ctx: ExtensionContext): void {
		const id = ctx.sessionManager.getSessionId();
		this.piSessionId = id;
		const branch = ctx.sessionManager.getBranch();
		let state: PersistedState | undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i] as { type: string; customType?: string; data?: PersistedState };
			if (e.type !== "custom" || e.customType !== SESSION_ENTRY) continue;
			// A forked session inherits its parent's entries; never resume the parent's engine sessions.
			if (e.data?.piSessionId === id) state = e.data;
			break;
		}
		this.claude.setSession(state?.claude);
		this.dirty = false;
		debug("restore", { id, claude: state?.claude?.sessionId });
	}

	reset(ctx: ExtensionContext): void {
		this.piSessionId = ctx.sessionManager.getSessionId();
		this.claude.setSession(undefined);
		this.dirty = false;
	}

	persist(): void {
		if (!this.dirty || !this.piSessionId) return;
		this.dirty = false;
		const state: PersistedState = { piSessionId: this.piSessionId, claude: this.claude.session };
		this.pi.appendEntry(SESSION_ENTRY, state);
		debug("persist", state);
	}

	async status(): Promise<string> {
		const lines: string[] = ["pi-bridge status"];
		lines.push(`config: ${this.sources.length ? this.sources.map((s) => (s.error ? `${s.path} (invalid: ${s.error})` : s.path)).join(", ") : "defaults"}`);

		const c = this.config.claude;
		if (!c.enabled) lines.push("claude: disabled");
		else if (!this.claudeExe) lines.push(`claude: executable not found${c.executable ? ` (${c.executable})` : " on PATH"}`);
		else {
			const [version, auth] = await Promise.all([runVersion(this.claudeExe), claudeAuthStatus(this.claudeExe)]);
			const login = auth ? (auth.loggedIn ? `logged in (${auth.authMethod ?? "unknown method"})` : "not logged in") : "login status unknown";
			lines.push(`claude: ${this.claudeExe} ${version ?? "(version unknown)"}, ${login}, ${this.claudeReady() ? claudeModels().length : 0} models`);
		}

		const a = this.config.agy;
		if (!a.enabled) lines.push("agy: disabled");
		else if (!this.agyExe) lines.push(`agy: executable not found${a.executable ? ` (${a.executable})` : " on PATH"}`);
		else {
			const version = await runVersion(this.agyExe);
			const s = this.agyStatus;
			const state =
				s.state === "ok" ? `models fetched ${new Date(s.fetchedAt).toLocaleString()}` : s.state === "signed-out" ? "not signed in" : s.state === "error" ? `model list failed: ${s.error}` : "model list not fetched yet";
			const ids = this.agyReady() ? agyModels(this.agyAvailable!).map((m) => m.id) : [];
			lines.push(`agy: ${this.agyExe} ${version ?? "(version unknown)"}, ${state}, ${ids.length} models${ids.length ? ` (${ids.join(", ")})` : ""}`);
		}
		return lines.join("\n");
	}
}

export default async function (pi: ExtensionAPI) {
	const bridge = new Bridge(pi);
	bridge.loadConfig();
	// First run has no cached agy model list: wait for it once (~6s) so the
	// Gemini models are there at startup. Later runs refresh in the background.
	if (bridge.agyExe && !bridge.agyAvailable) await bridge.refreshAgy();
	else void bridge.refreshAgy();
	bridge.register("load");

	pi.on("session_start", async (event, ctx) => {
		bridge.cwd = ctx.cwd;
		bridge.loadConfig(ctx);
		bridge.register("session_start");
		if (event.reason !== "startup" && event.reason !== "reload") await bridge.claude.cancel("Session changed");
		if (event.reason === "new" || event.reason === "fork") bridge.reset(ctx);
		else bridge.restore(ctx);
	});
	pi.on("message_end", (event) => {
		const m = (event as { message?: { role?: string; provider?: string } }).message;
		if (m?.role === "assistant" && m.provider === PROVIDER_ID) bridge.persist();
	});
	pi.on("agent_end", () => bridge.persist());
	pi.on("session_shutdown", async () => {
		bridge.persist();
		await bridge.claude.cancel("Pi is shutting down");
	});

	pi.registerCommand("bridge", {
		description: "pi-bridge status (`/bridge refresh` re-reads the agy model list)",
		getArgumentCompletions: (prefix) => ["refresh"].filter((s) => s.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			if (args.trim() === "refresh") {
				bridge.loadConfig(ctx);
				await bridge.refreshAgy();
				bridge.register("command");
			}
			ctx.ui.notify(await bridge.status(), "info");
		},
	});
}
