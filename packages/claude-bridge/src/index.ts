// claude-bridge: a Pi provider (`bridge`) over the logged-in claude CLI.
import { type AssistantMessageEventStream, createProvider, type Model, type Provider, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claudeAuthStatus, hasClaudeCredentials, resolveExecutable, runVersion } from "./cli.ts";
import { type BridgeConfig, type ConfigSource, loadConfig } from "./config.ts";
import { debug, setDebug } from "./debug.ts";
import { ClaudeEngine, probeClaudeModels } from "./engine.ts";
import { BRIDGE_API, type BridgeModel, claudeModels, mergeClaudeModels, PROVIDER_ID } from "./models.ts";
import type { EngineSession } from "./session-plan.ts";
import { errorStream } from "./stream-util.ts";

export const SESSION_ENTRY = "pi-bridge";

/** Persisted per Pi session as a custom entry. */
export interface PersistedState {
	piSessionId: string;
	claude?: EngineSession;
}

export class ClaudeBridge {
	config!: BridgeConfig;
	sources: ConfigSource[] = [];
	claudeExe?: string;
	cwd = process.cwd();
	piSessionId?: string;
	modelRegistry?: ExtensionContext["modelRegistry"];
	provider?: Provider;
	private cachedModels?: BridgeModel[];
	/** Engine session changed since the last persisted entry. */
	dirty = false;
	readonly claude: ClaudeEngine;
	private readonly probeModels: typeof probeClaudeModels;

	constructor(private pi: ExtensionAPI, deps: { probeModels?: typeof probeClaudeModels } = {}) {
		this.probeModels = deps.probeModels ?? probeClaudeModels;
		this.claude = new ClaudeEngine({
			config: () => this.config,
			executable: () => this.claudeExe,
			cwd: () => this.cwd,
			onSession: () => {
				this.dirty = true;
			},
		});
	}

	loadConfig(ctx?: ExtensionContext): void {
		const { config, sources } = loadConfig({ cwd: ctx?.cwd ?? process.cwd(), projectTrusted: ctx?.isProjectTrusted() ?? false });
		this.config = config;
		this.sources = sources;
		setDebug(config.debug);
		const nextExe = config.enabled ? resolveExecutable(config.executable, ["claude"]) : undefined;
		if (nextExe !== this.claudeExe) this.cachedModels = undefined;
		this.claudeExe = nextExe;
		const redactedEnv = Object.fromEntries(Object.entries(config.env).map(([k, v]) => [k, v ? "[redacted]" : ""]));
		debug("config", { config: { ...config, env: redactedEnv }, sources, claudeExe: this.claudeExe });
	}

	claudeReady(): boolean {
		return !!this.claudeExe && hasClaudeCredentials();
	}

	models() {
		return this.claudeReady() ? (this.cachedModels ?? claudeModels()) : [];
	}

	register(trigger: string): void {
		const stamp = (list: BridgeModel[]) => list.map((m) => ({ ...m, api: BRIDGE_API, baseUrl: BRIDGE_API, provider: PROVIDER_ID }));
		const ready = this.claudeReady();
		const models = stamp(this.models());
		const source = ready ? "Claude Code login" : undefined;
		const streamSimple = (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => this.stream(model, context, options);
		const provider = createProvider({
			id: PROVIDER_ID,
			name: "Claude Bridge",
			baseUrl: BRIDGE_API,
			auth: {
				apiKey: {
					name: "Claude Code CLI login",
					check: async () => (source ? { type: "api_key" as const, source } : undefined),
					resolve: async () => (source ? { auth: { apiKey: "not-used" }, source } : undefined),
				},
			},
			models,
			fetchModels: ready
				? async (refreshCtx) => {
						const exe = this.claudeExe;
						if (!exe) return stamp(this.models());
						const live = this.modelRegistry?.getProvider("anthropic")?.getModels() ?? [];
						try {
							const supported = await this.probeModels({ executable: exe, cwd: this.cwd, env: this.config.env, signal: refreshCtx.signal });
							const merged = mergeClaudeModels(claudeModels(), live, supported);
							this.cachedModels = merged;
							debug("model refresh", { live: live.length, supported: supported.length, total: merged.length });
							return stamp(merged);
						} catch (err) {
							debug("model refresh failed", String(err));
							throw err;
						}
					}
				: undefined,
			api: { stream: streamSimple, streamSimple },
		});
		this.provider = provider;
		this.pi.registerProvider(provider);
		debug("register", trigger, models.map((m) => m.id));
	}

	stream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
		if (model.id.startsWith("claude-")) return this.claude.stream(model, context, options);
		return errorStream(model, `claude-bridge: ${model.id} is not served by the bridge provider.`);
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
		const lines: string[] = ["claude-bridge status"];
		lines.push(`config: ${this.sources.length ? this.sources.map((s) => (s.error ? `${s.path} (invalid: ${s.error})` : s.path)).join(", ") : "defaults"}`);

		const c = this.config;
		if (!c.enabled) lines.push("claude: disabled");
		else if (!this.claudeExe) lines.push(`claude: executable not found${c.executable ? ` (${c.executable})` : " on PATH"}`);
		else {
			const [version, auth] = await Promise.all([runVersion(this.claudeExe), claudeAuthStatus(this.claudeExe)]);
			const login = auth ? (auth.loggedIn ? `logged in (${auth.authMethod ?? "unknown method"})` : "not logged in") : "login status unknown";
			const modelCount = this.claudeReady() ? (this.provider?.getModels().length ?? claudeModels().length) : 0;
			lines.push(`claude: ${this.claudeExe} ${version ?? "(version unknown)"}, ${login}, ${modelCount} models`);
		}
		return lines.join("\n");
	}
}

export default async function (pi: ExtensionAPI) {
	const bridge = new ClaudeBridge(pi);
	bridge.loadConfig();
	bridge.register("load");

	pi.on("session_start", async (event, ctx) => {
		bridge.cwd = ctx.cwd;
		bridge.modelRegistry = ctx.modelRegistry;
		bridge.loadConfig(ctx);
		bridge.register("session_start");
		if (event.reason !== "startup" && event.reason !== "reload") await bridge.claude.cancel("Session changed");
		if (event.reason === "new" || event.reason === "fork") bridge.reset(ctx);
		else bridge.restore(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		await bridge.claude.cancel("Session tree changed");
		bridge.restore(ctx);
	});
	pi.on("message_end", (event) => {
		const m = (event as { message?: { role?: string; provider?: string } }).message;
		if (m?.role === "assistant" && m.provider === PROVIDER_ID) bridge.persist();
	});
	pi.on("agent_end", async () => {
		bridge.persist();
		await bridge.claude.cancel("Agent ended");
	});
	pi.on("session_shutdown", async () => {
		bridge.persist();
		await bridge.claude.cancel("Pi is shutting down");
	});

	pi.registerCommand("bridge", {
		description: "claude-bridge status (`/bridge refresh` re-reads config)",
		getArgumentCompletions: (prefix) => ["refresh"].filter((s) => s.startsWith(prefix)).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			if (args.trim() === "refresh") {
				bridge.modelRegistry = ctx.modelRegistry;
				bridge.loadConfig(ctx);
				bridge.register("command");
				if (bridge.claudeReady()) {
					await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID] }).catch((err) => debug("command model refresh failed", String(err)));
				}
			}
			ctx.ui.notify(await bridge.status(), "info");
		},
	});
}
