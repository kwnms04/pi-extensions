// Claude engine: one Agent SDK query() per Pi user turn, Pi's tools served by
// an in-process MCP server, tool round trips matched by claudecode/toolUseId.
import { type ModelInfo, type Options, query, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AssistantMessageEventStream, Model, SimpleStreamOptions, Tool, TranscriptContext, UserMessage } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { type BridgeConfig, EFFORTS, resolveEffort } from "./config.ts";
import { debug } from "./debug.ts";
import { type ConversationMessage, conversation, fingerprint, type McpToolResult, mcpError, toMcpResult, toolInputSchema, trailingInput, transcriptText, userBlocks } from "./pi-convert.ts";
import { type EngineSession, planTurn } from "./session-plan.ts";
import { TurnWriter } from "./turn-writer.ts";
import { AsyncQueue } from "./async-queue.ts";

export const MCP_SERVER = "bridge";
const TOOL_PREFIX = `mcp__${MCP_SERVER}__`;
const TOOL_USE_ID_META = "claudecode/toolUseId";
const INTERRUPT_TIMEOUT_MS = 2_000;

/** External Anthropic env vars stripped by default so the child claude uses subscription login. */
export const STRIPPED_ANTHROPIC_ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

/** Build the child claude env: strip external Anthropic vars, apply defaults, then config overrides ("" removes). */
export function buildChildEnv(
	overrides?: Record<string, string>,
	extra?: Record<string, string>,
	base: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...base };
	for (const key of STRIPPED_ANTHROPIC_ENV) delete env[key];
	if (extra) Object.assign(env, extra);
	if (overrides) {
		for (const [k, v] of Object.entries(overrides)) {
			if (v === "") delete env[k];
			else env[k] = v;
		}
	}
	return env;
}

/** Claude Code built-ins, removed by name as well as by `tools: []` (from pi-claude-bridge). */
export const DISALLOWED_BUILTIN_TOOLS = [
	"Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "Bash", "NotebookEdit", "WebFetch", "WebSearch",
	"Agent", "Task", "EnterWorktree", "ExitWorktree", "CronList", "CronCreate", "CronDelete", "TeamCreate", "TeamDelete",
	"TaskOutput", "TaskStop", "SendMessage", "Skill", "TodoRead", "TodoWrite", "ListMcpResources", "ReadMcpResource",
	"AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ToolSearch", "ScheduleWakeup",
];

export const HISTORY_PREAMBLE =
	"The conversation so far happened outside this session. Its transcript follows for context; tool calls in it already ran and their results are included. Continue from the latest user message.";

export interface ClaudeEngineDeps {
	config(): BridgeConfig;
	executable(): string | undefined;
	cwd(): string;
	/** Called when the engine session changes (persist it). */
	onSession(session: EngineSession | undefined): void;
	/** Test seam. */
	query?: typeof query;
	/** Test seam: ms to wait for graceful interrupt/exit before force-closing the CLI. */
	interruptTimeoutMs?: number;
}

interface ActiveQuery {
	q: Query;
	input: AsyncQueue<SDKUserMessage>;
	model: Model<any>;
	/** Pi stream receiving the current API message, or null while Pi runs tools. */
	out: TurnWriter | null;
	/** MCP handlers waiting for a Pi result, by tool_use id. */
	waiting: Map<string, (r: McpToolResult) => void>;
	/** Pi results that arrived before their MCP handler. */
	results: Map<string, McpToolResult>;
	/** Tool calls handed to Pi and not answered yet. */
	forwarded: Set<string>;
	sessionId?: string;
	/** Pi conversation as of the latest provider call. */
	piMessages: ConversationMessage[];
	assistantIds: string[];
	toolCallIds: string[];
	stderr: string[];
	ended: Promise<void>;
	interrupted: boolean;
	violated: boolean;
	closed: boolean;
}

export class ClaudeEngine {
	session?: EngineSession;
	private active?: ActiveQuery;
	private runSeq = 0;
	private lostTools?: { ids: Set<string>; message: string };

	constructor(private deps: ClaudeEngineDeps) {}

	setSession(session: EngineSession | undefined): void {
		this.session = session;
		this.lostTools = undefined;
	}

	stream(model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const writer = new TurnWriter(model);
		this.run(writer, model, context, options).catch((err) => {
			debug("claude run failed", String(err?.stack ?? err));
			writer.fail("error", `pi-bridge (claude): ${err instanceof Error ? err.message : String(err)}`);
		});
		return writer.stream;
	}

	/** Stop the running query, if any (session switch, shutdown). */
	async cancel(reason: string): Promise<void> {
		this.runSeq++;
		this.lostTools = undefined;
		const active = this.active;
		if (!active) return;
		await this.interrupt(active, reason);
		await active.ended;
	}

	private async run(writer: TurnWriter, model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions): Promise<void> {
		if (options?.signal?.aborted) return writer.fail("aborted", "Aborted");
		const msgs = conversation(context.messages);
		if (options?.cacheRetention === "none" || options?.disableContinuation) return this.runOneShot(writer, model, context, msgs, options);

		if (this.active && !this.active.interrupted) {
			const { results, users } = trailingInput(msgs);
			if (results.some((r) => this.active!.forwarded.has(r.toolCallId))) return this.continueQuery(this.active, writer, msgs, results, users, options);
		}

		const seq = ++this.runSeq;
		while (this.active) {
			const active = this.active;
			debug("claude: new turn while a query is still open; stopping it", { forwarded: [...active.forwarded] });
			await this.interrupt(active, "Superseded by a new message");
			if (options?.signal?.aborted) return writer.fail("aborted", "Aborted");
			if (seq !== this.runSeq) return writer.fail("aborted", "Superseded by a new message");
			await active.ended;
			if (options?.signal?.aborted) return writer.fail("aborted", "Aborted");
			if (seq !== this.runSeq) return writer.fail("aborted", "Superseded by a new message");
		}

		if (options?.signal?.aborted) return writer.fail("aborted", "Aborted");
		if (seq !== this.runSeq) return writer.fail("aborted", "Superseded by a new message");

		const plan = planTurn(msgs, this.session);
		debug("claude plan", plan.kind, plan.kind === "replay" ? plan.reason : "");
		if (plan.kind === "nothing") {
			const { results } = trailingInput(msgs);
			if (results.length) {
				const lost = this.lostTools;
				const matched = lost && results.some((r) => lost.ids.has(r.toolCallId));
				this.lostTools = undefined;
				if (this.session) {
					this.session = undefined;
					this.deps.onSession(undefined);
				}
				writer.fail("error", matched ? lost.message : "Claude Code session ended before receiving tool results.");
				return;
			}
			writer.finish("stop");
			return;
		}
		this.lostTools = undefined;
		const prompt: SDKUserMessage["message"]["content"] =
			plan.kind === "replay"
				? [{ type: "text", text: `${HISTORY_PREAMBLE}\n\n<transcript>\n${transcriptText(plan.history)}\n</transcript>` }, ...toAnthropicBlocks(plan.prompt)]
				: toAnthropicBlocks(plan.prompt);
		this.startQuery(writer, model, context, msgs, prompt, plan.kind === "resume" ? plan.sessionId : undefined, options);
	}

	private continueQuery(active: ActiveQuery, writer: TurnWriter, msgs: ConversationMessage[], results: { toolCallId: string }[], users: UserMessage[], options?: SimpleStreamOptions): void {
		active.out = writer;
		active.piMessages = msgs;
		this.bindAbort(active, writer, options);
		for (const r of results as Parameters<typeof toMcpResult>[0][]) {
			if (!active.forwarded.delete(r.toolCallId)) continue;
			const value = toMcpResult(r);
			const waiter = active.waiting.get(r.toolCallId);
			if (waiter) {
				active.waiting.delete(r.toolCallId);
				waiter(value);
			} else active.results.set(r.toolCallId, value);
		}
		// Steering: user messages Pi delivered alongside the results join the running turn.
		if (users.length) active.input.push(sdkUser(toAnthropicBlocks(users)));
	}

	private startQuery(writer: TurnWriter, model: Model<any>, context: TranscriptContext, msgs: ConversationMessage[], prompt: SDKUserMessage["message"]["content"], resume: string | undefined, options?: SimpleStreamOptions): void {
		const config = this.deps.config();
		const exe = this.deps.executable();
		if (!exe) return writer.fail("error", "pi-bridge: claude executable not found.");

		const input = new AsyncQueue<SDKUserMessage>();
		input.push(sdkUser(prompt));
		const tools = getCurrentTools(context.messages);
		let active!: ActiveQuery;
		const effort = claudeEffort(config, model, options?.reasoning);
		const queryOptions: Options = {
			cwd: this.deps.cwd(),
			model: model.id,
			pathToClaudeCodeExecutable: exe,
			systemPrompt: getCurrentSystemPrompt(context.messages),
			tools: [],
			disallowedTools: DISALLOWED_BUILTIN_TOOLS,
			allowedTools: [`${TOOL_PREFIX}*`],
			permissionMode: "dontAsk",
			strictMcpConfig: true,
			settingSources: [],
			mcpServers: { [MCP_SERVER]: { type: "sdk", name: MCP_SERVER, instance: this.mcpServer(tools, () => active) } },
			includePartialMessages: true,
			env: buildChildEnv(config.env, {
				ENABLE_CLAUDEAI_MCP_SERVERS: "0",
				DISABLE_AUTO_COMPACT: "1",
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			}),
			settings: { env: { ENABLE_CLAUDEAI_MCP_SERVERS: "0" }, ...(config.fastMode ? { fastMode: true } : {}) } as Options["settings"],
			...(effort ? { effort: effort as Options["effort"], extraArgs: { "thinking-display": "summarized" } } : {}),
			...(resume ? { resume } : {}),
			stderr: (data) => {
				active?.stderr.push(data);
				if (active && active.stderr.length > 50) active.stderr.shift();
			},
		};
		debug("claude query", { model: model.id, effort, resume, tools: tools.map((t) => t.name), cwd: queryOptions.cwd });

		const q = (this.deps.query ?? query)({ prompt: input, options: queryOptions });
		let endedResolve!: () => void;
		active = {
			q, input, model, out: writer, waiting: new Map(), results: new Map(), forwarded: new Set(), piMessages: msgs,
			assistantIds: [], toolCallIds: [], stderr: [], interrupted: false, violated: false, closed: false,
			ended: new Promise<void>((r) => (endedResolve = r)),
		};
		this.active = active;
		this.bindAbort(active, writer, options);
		void this.consume(active, resume).finally(() => {
			if (this.active === active) this.active = undefined;
			endedResolve();
		});
	}

	private mcpServer(tools: Tool[], active: () => ActiveQuery): McpServer {
		const server = new McpServer({ name: MCP_SERVER, version: "0.1.0" }, { capabilities: { tools: {} } });
		server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: toolInputSchema(t) as { type: "object" } })),
		}));
		server.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
			const id = req.params._meta?.[TOOL_USE_ID_META];
			const a = active();
			if (typeof id !== "string") return mcpError("pi-bridge: tool call without a tool_use id");
			const ready = a.results.get(id);
			if (ready) {
				a.results.delete(id);
				return ready;
			}
			return new Promise<McpToolResult>((resolve) => {
				a.waiting.set(id, resolve);
				extra.signal.addEventListener("abort", () => {
					if (a.waiting.get(id) === resolve) a.waiting.delete(id);
					resolve(mcpError("Tool call cancelled."));
				});
			});
		});
		return server;
	}

	private bindAbort(active: ActiveQuery, writer: TurnWriter, options?: SimpleStreamOptions): void {
		const signal = options?.signal;
		if (!signal) return;
		if (signal.aborted) {
			if (active.out === writer) void this.interrupt(active, "Aborted by user");
			return;
		}
		signal.addEventListener("abort", () => {
			if (active.out === writer) void this.interrupt(active, "Aborted by user");
		}, { once: true });
	}

	private closeQuery(active: ActiveQuery): void {
		if (active.closed) return;
		active.closed = true;
		active.input.close();
		try {
			active.q.close?.();
		} catch (err) {
			debug("claude close failed", String(err));
		}
	}

	private async interrupt(active: ActiveQuery, reason: string): Promise<void> {
		if (active.interrupted) return;
		active.interrupted = true;
		for (const [, resolve] of active.waiting) resolve(mcpError(`Tool call cancelled: ${reason}.`));
		active.waiting.clear();
		active.out?.fail("aborted", reason);
		active.out = null;

		const timeoutMs = this.deps.interruptTimeoutMs ?? INTERRUPT_TIMEOUT_MS;
		let timedOutResolve!: () => void;
		const timedOut = new Promise<void>((r) => (timedOutResolve = r));
		const timer = setTimeout(() => {
			debug("claude interrupt timed out; closing query");
			this.closeQuery(active);
			timedOutResolve();
		}, timeoutMs);
		timer.unref?.();
		void active.ended.finally(() => clearTimeout(timer));

		try {
			const req = Promise.resolve(active.q.interrupt());
			req.catch(() => {});
			await Promise.race([req, active.ended, timedOut]);
		} catch (err) {
			debug("claude interrupt failed", String(err));
			this.closeQuery(active);
		}
		active.input.close();
	}

	private async consume(active: ActiveQuery, resume: string | undefined): Promise<void> {
		let blocks = new Map<number, { kind: "text" | "thinking" | "tool"; piIndex: number }>();
		let stopReason: string | null = null;
		let resultError: string | undefined;
		try {
			for await (const m of active.q as AsyncIterable<SDKMessage>) {
				if (m.type === "system" && m.subtype === "init") {
					active.sessionId = m.session_id;
					const foreign = m.tools.filter((t) => !t.startsWith(TOOL_PREFIX));
					if (foreign.length) {
						await this.violation(active, `Claude Code exposed non-Pi tools: ${foreign.join(", ")}`);
						break;
					}
					continue;
				}
				if (m.type === "stream_event") {
					if (m.parent_tool_use_id) continue;
					const out = active.out;
					const ev = m.event;
					if (ev.type === "message_start") {
						blocks = new Map();
						stopReason = null;
						if (!out) continue;
						out.msg.responseId = ev.message.id;
						active.assistantIds.push(ev.message.id);
						const u = ev.message.usage;
						out.setUsage({ input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 });
						out.start();
					} else if (!out) {
						continue;
					} else if (ev.type === "content_block_start") {
						const b = ev.content_block;
						if (b.type === "text") blocks.set(ev.index, { kind: "text", piIndex: out.openText() });
						else if (b.type === "thinking") blocks.set(ev.index, { kind: "thinking", piIndex: out.openThinking() });
						else if (b.type === "redacted_thinking") blocks.set(ev.index, { kind: "thinking", piIndex: out.openThinking(true, b.data) });
						else if (b.type === "tool_use") {
							if (!b.name.startsWith(TOOL_PREFIX)) {
								await this.violation(active, `Claude tried to call a non-Pi tool: ${b.name}`);
								break;
							}
							blocks.set(ev.index, { kind: "tool", piIndex: out.openToolCall(b.id, b.name.slice(TOOL_PREFIX.length)) });
							active.toolCallIds.push(b.id);
						}
					} else if (ev.type === "content_block_delta") {
						const b = blocks.get(ev.index);
						if (!b) continue;
						const d = ev.delta;
						if (d.type === "text_delta") out.appendText(b.piIndex, d.text);
						else if (d.type === "thinking_delta") out.appendThinking(b.piIndex, d.thinking);
						else if (d.type === "signature_delta") out.setThinkingSignature(b.piIndex, d.signature);
						else if (d.type === "input_json_delta") out.appendToolArgs(b.piIndex, d.partial_json);
					} else if (ev.type === "content_block_stop") {
						const b = blocks.get(ev.index);
						if (!b) continue;
						if (b.kind === "text") out.closeText(b.piIndex);
						else if (b.kind === "thinking") out.closeThinking(b.piIndex);
						else out.closeToolCall(b.piIndex);
					} else if (ev.type === "message_delta") {
						stopReason = ev.delta.stop_reason ?? stopReason;
						if (ev.usage?.output_tokens != null) out.setUsage({ output: ev.usage.output_tokens });
					} else if (ev.type === "message_stop") {
						if (stopReason === "tool_use" && out.toolCalls().length) {
							for (const call of out.toolCalls()) active.forwarded.add(call.id);
							active.out = null;
							out.finish("toolUse");
						} else {
							// Final message of the turn: record the session before Pi's message_end fires.
							this.recordSession(active);
							active.out = null;
							out.finish(stopReason === "max_tokens" ? "length" : "stop");
						}
					}
					continue;
				}
				if (m.type === "result") {
					if (m.subtype !== "success" || m.is_error) resultError = resultErrorMessage(m);
					active.input.close();
				}
			}
		} catch (err) {
			resultError = err instanceof Error ? err.message : String(err);
			debug("claude consume error", resultError, active.stderr.join(""));
		} finally {
			for (const [, resolve] of active.waiting) resolve(mcpError("Claude Code session ended."));
			active.waiting.clear();
			this.closeQuery(active);
			const out = active.out;
			active.out = null;
			if (out && !out.isClosed) {
				if (active.interrupted) out.fail("aborted", "Aborted");
				else out.fail("error", resultError ? `Claude Code: ${resultError}` : `Claude Code exited unexpectedly.${tail(active.stderr)}`);
			}
			const lostTools = !active.interrupted && active.forwarded.size > 0;
			if (lostTools) {
				this.lostTools = {
					ids: new Set(active.forwarded),
					message: resultError
						? `Claude Code exited before receiving tool results: ${resultError}`
						: `Claude Code exited unexpectedly before receiving tool results.${tail(active.stderr)}`,
				};
			}
			if (active.sessionId && !active.violated && !lostTools && (!resultError || active.assistantIds.length > 0)) this.recordSession(active);
			// A resume target that no longer exists: drop it so the next turn replays history instead.
			if (resume && resultError && /no conversation found|session.*not found/i.test(resultError)) {
				this.session = undefined;
				this.deps.onSession(undefined);
			}
		}
	}

	private recordSession(active: ActiveQuery): void {
		if (!active.sessionId) return;
		this.session = {
			sessionId: active.sessionId,
			cursor: active.piMessages.length,
			fingerprint: fingerprint(active.piMessages),
			assistantIds: [...active.assistantIds],
			toolCallIds: [...active.toolCallIds],
		};
		this.deps.onSession(this.session);
	}

	private async violation(active: ActiveQuery, message: string): Promise<void> {
		debug("claude isolation violation", message);
		active.violated = true;
		active.out?.fail("error", `pi-bridge stopped the turn: ${message}`);
		active.out = null;
		await this.interrupt(active, message);
	}

	/** Pi-driven one-shot (compaction, branch summary): no tools, no session. */
	private async runOneShot(writer: TurnWriter, model: Model<any>, context: TranscriptContext, msgs: ConversationMessage[], options?: SimpleStreamOptions): Promise<void> {
		const exe = this.deps.executable();
		if (!exe) return writer.fail("error", "pi-bridge: claude executable not found.");
		const last = msgs.at(-1);
		const history = last?.role === "user" ? msgs.slice(0, -1) : msgs;
		const prompt: SDKUserMessage["message"]["content"] = [
			...(history.length ? [{ type: "text" as const, text: `<transcript>\n${transcriptText(history)}\n</transcript>` }] : []),
			...(last?.role === "user" ? toAnthropicBlocks([last]) : []),
		];
		const abort = new AbortController();
		let q: Query | undefined;
		let closed = false;
		const closeOneShot = () => {
			if (closed) return;
			closed = true;
			try {
				q?.close?.();
			} catch (err) {
				debug("claude one-shot close failed", String(err));
			}
		};
		const onAbort = () => {
			abort.abort();
			closeOneShot();
		};
		let text = "";
		let error: string | undefined;
		try {
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			q = (this.deps.query ?? query)({
				prompt: (async function* () {
					yield sdkUser(prompt);
				})(),
				options: {
					cwd: this.deps.cwd(), model: model.id, pathToClaudeCodeExecutable: exe, systemPrompt: getCurrentSystemPrompt(context.messages),
					tools: [], disallowedTools: DISALLOWED_BUILTIN_TOOLS, permissionMode: "dontAsk", strictMcpConfig: true, settingSources: [],
					persistSession: false, maxTurns: 1, abortController: abort,
					env: buildChildEnv(this.deps.config().env, { ENABLE_CLAUDEAI_MCP_SERVERS: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }),
				},
			});
			for await (const m of q) {
				if (m.type === "assistant" && !m.parent_tool_use_id) for (const b of m.message.content) if (b.type === "text") text += b.text;
				if (m.type === "result" && (m.subtype !== "success" || m.is_error)) error = resultErrorMessage(m);
			}
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			options?.signal?.removeEventListener("abort", onAbort);
			closeOneShot();
		}
		if (abort.signal.aborted) return writer.fail("aborted", "Aborted");
		if (error) return writer.fail("error", `Claude Code: ${error}`);
		const i = writer.openText();
		writer.appendText(i, text);
		writer.closeText(i);
		writer.finish("stop");
	}
}

function resultErrorMessage(m: Extract<SDKMessage, { type: "result" }>): string {
	if ("result" in m && typeof m.result === "string" && m.result) return m.result;
	if (m.subtype === "success") return "Claude Code reported an error";
	return ("errors" in m && m.errors?.length ? m.errors.join("\n") : "") || m.subtype;
}

function tail(lines: string[]): string {
	const t = lines.join("").trim().split("\n").slice(-5).join("\n");
	return t ? `\n${t}` : "";
}

export function sdkUser(content: SDKUserMessage["message"]["content"]): SDKUserMessage {
	return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: randomUUID() } as SDKUserMessage;
}

export function toAnthropicBlocks(users: UserMessage[]): Exclude<SDKUserMessage["message"]["content"], string> {
	return users.flatMap(userBlocks).map((b) =>
		b.type === "text" ? { type: "text" as const, text: b.text } : { type: "image" as const, source: { type: "base64" as const, media_type: b.mimeType as "image/png", data: b.data } },
	);
}

/** Pi thinking level → Claude effort, with the bridge's overrides. */
export function claudeEffort(config: BridgeConfig, model: Model<any>, reasoning: string | undefined): string | undefined {
	const map = model.thinkingLevelMap as Record<string, string | null | undefined> | undefined;
	// A null entry marks the level unsupported by this model: send no effort.
	const raw = !reasoning || reasoning === "off" ? undefined : map && reasoning in map ? (map[reasoning] ?? undefined) : reasoning;
	const mapped = raw && (EFFORTS as readonly string[]).includes(raw) ? raw : undefined;
	return resolveEffort(config, model.id, mapped);
}

export interface ProbeModelsOptions {
	executable: string;
	cwd: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	env?: Record<string, string>;
	/** Test seam. */
	query?: typeof query;
}

const MODEL_PROBE_TIMEOUT_MS = 3_000;

/** Query the logged-in Claude Code account's supported models without sending a turn. */
export async function probeClaudeModels(opts: ProbeModelsOptions): Promise<ModelInfo[]> {
	opts.signal?.throwIfAborted();
	const controller = new AbortController();
	const onAbort = () => controller.abort(opts.signal?.reason ?? new Error("Aborted"));
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => controller.abort(new Error("Claude model probe timed out")), opts.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS);
	timer.unref?.();
	const cancelled = new Promise<never>((_, reject) => {
		controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
	});
	let probe: Query | undefined;
	try {
		probe = (opts.query ?? query)({
			// An empty input stream initializes the control channel without running a model turn.
			prompt: (async function* () {})(),
			options: {
				cwd: opts.cwd,
				pathToClaudeCodeExecutable: opts.executable,
				abortController: controller,
				tools: [],
				strictMcpConfig: true,
				settingSources: [],
				persistSession: false,
				settings: { disableAllHooks: true, env: { ENABLE_CLAUDEAI_MCP_SERVERS: "0" } } as Options["settings"],
				env: buildChildEnv(opts.env, {
					ENABLE_CLAUDEAI_MCP_SERVERS: "0",
					CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
				}),
			},
		});
		const supported = probe.supportedModels();
		supported.catch(() => {});
		return await Promise.race([supported, cancelled]);
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		probe?.close();
	}
}
