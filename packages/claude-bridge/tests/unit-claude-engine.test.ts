// Drives ClaudeEngine with a fake Agent SDK query() that talks to the bridge's
// real in-process MCP server through an MCP client.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, AssistantMessageEvent, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { claudeEffort, ClaudeEngine, probeClaudeModels } from "../src/engine.ts";
import { defaultConfig } from "../src/config.ts";
import type { EngineSession } from "../src/session-plan.ts";
import { TurnWriter } from "../src/turn-writer.ts";

const model = { id: "claude-haiku-4-5", name: "Haiku", api: "pi-bridge", provider: "bridge", baseUrl: "", reasoning: true, input: ["text"], cost: {} as any, contextWindow: 1, maxTokens: 1 } as Model<any>;
const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];

function context(messages: any[]): TranscriptContext {
	return { messages: [{ role: "system", content: "SYS", toolsAdded: tools }, ...messages] } as TranscriptContext;
}

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<{ types: string[]; final: AssistantMessage }> {
	const types: string[] = [];
	let final!: AssistantMessage;
	for await (const e of stream) {
		types.push(e.type);
		if (e.type === "done") final = e.message;
		if (e.type === "error") final = e.error;
	}
	return { types, final };
}

const se = (event: any) => ({ type: "stream_event", event, parent_tool_use_id: null });

/** Fake query(): first message calls `read`, second answers with the tool's text. */
function fakeQuery(calls: { options: any; prompts: any[] }[]) {
	return ({ prompt, options }: any) => {
		const record = { options, prompts: [] as any[] };
		calls.push(record);
		let activeClient: Client | undefined;
		const gen = (async function* () {
			const it = (prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
			record.prompts.push((await it.next()).value);
			const [ct, st] = InMemoryTransport.createLinkedPair();
			await options.mcpServers.bridge.instance.connect(st);
			const client = new Client({ name: "fake-cc", version: "1" });
			activeClient = client;
			await client.connect(ct);
			const listed = await client.listTools();
			yield { type: "system", subtype: "init", session_id: "sess-1", tools: listed.tools.map((t: any) => `mcp__bridge__${t.name}`) };
			yield se({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10, output_tokens: 0 } } });
			yield se({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__bridge__read", input: {} } });
			yield se({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } });
			yield se({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } });
			yield se({ type: "content_block_stop", index: 0 });
			yield se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } });
			yield se({ type: "message_stop" });
			const res: any = await client.callTool({ name: "read", arguments: { path: "a.txt" }, _meta: { "claudecode/toolUseId": "toolu_1" } });
			yield se({ type: "message_start", message: { id: "msg_2", usage: { input_tokens: 20, output_tokens: 0 } } });
			yield se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
			yield se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `file says ${res.content[0].text}` } });
			yield se({ type: "content_block_stop", index: 0 });
			yield se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } });
			yield se({ type: "message_stop" });
			yield { type: "result", subtype: "success", is_error: false, result: "done" };
			await client.close();
		})();
		return Object.assign(gen, {
			interrupt: async () => {
				await activeClient?.close().catch(() => {});
			},
		});
	};
}

test("tool round trip through the in-process MCP server, then resume", async () => {
	const calls: { options: any; prompts: any[] }[] = [];
	const sessions: (EngineSession | undefined)[] = [];
	const engine = new ClaudeEngine({ config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: (s) => sessions.push(s), query: fakeQuery(calls) as any });

	const u1 = { role: "user", content: "read a.txt", timestamp: 1 };
	const first = await collect(engine.stream(model, context([u1])));
	assert.equal(first.final.stopReason, "toolUse");
	const call = first.final.content.find((b) => b.type === "toolCall") as any;
	assert.deepEqual([call.id, call.name, call.arguments], ["toolu_1", "read", { path: "a.txt" }]);
	assert.equal(first.final.responseId, "msg_1");

	const opts = calls[0].options;
	assert.deepEqual(opts.tools, []);
	assert.equal(opts.permissionMode, "dontAsk");
	assert.deepEqual(opts.allowedTools, ["mcp__bridge__*"]);
	assert.deepEqual(opts.settingSources, []);
	assert.equal(opts.systemPrompt, "SYS");
	assert.equal(opts.resume, undefined);

	const toolResult = { role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "HELLO" }], isError: false, timestamp: 3 };
	const second = await collect(engine.stream(model, context([u1, first.final, toolResult])));
	assert.equal(second.final.stopReason, "stop");
	assert.equal((second.final.content[0] as any).text, "file says HELLO");
	assert.equal(second.final.usage.output, 7);

	await new Promise((r) => setTimeout(r, 10));
	const session = engine.session!;
	assert.equal(session.sessionId, "sess-1");
	assert.equal(session.cursor, 3);
	assert.deepEqual(session.toolCallIds, ["toolu_1"]);
	assert.ok(sessions.length > 0);

	// Next user turn resumes the same Claude session with only the new message.
	const u2 = { role: "user", content: "thanks", timestamp: 5 };
	const third = engine.stream(model, context([u1, first.final, toolResult, second.final, u2]));
	await collect(third);
	assert.equal(calls[1].options.resume, "sess-1");
	assert.deepEqual(calls[1].prompts[0].message.content, [{ type: "text", text: "thanks" }]);
	await engine.cancel("test done");
});

test("a non-Pi tool in init stops the turn and does not persist the session", async () => {
	const sessions: (EngineSession | undefined)[] = [];
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: (s) => sessions.push(s),
		query: (() => Object.assign((async function* () {
			yield { type: "system", subtype: "init", session_id: "s-bad", tools: ["Bash", "mcp__bridge__read"] };
		})(), { interrupt: async () => {} })) as any,
	});
	const r = await collect(engine.stream(model, context([{ role: "user", content: "hi", timestamp: 1 }])));
	assert.equal(r.final.stopReason, "error");
	assert.match(r.final.errorMessage ?? "", /non-Pi tools: Bash/);
	assert.equal(engine.session, undefined);
	assert.equal(sessions.length, 0);
});

test("an initial error without assistant output does not persist the session", async () => {
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (() => Object.assign((async function* () {
			yield { type: "system", subtype: "init", session_id: "s-err", tools: ["mcp__bridge__read"] };
			yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["rate limited"] };
		})(), { interrupt: async () => {} })) as any,
	});
	const r = await collect(engine.stream(model, context([{ role: "user", content: "hi", timestamp: 1 }])));
	assert.equal(r.final.stopReason, "error");
	assert.equal(engine.session, undefined);
});

test("claudeEffort drops unsupported levels like minimal when thinkingLevelMap omits them", () => {
	const opus46 = { ...model, id: "claude-opus-4-6", thinkingLevelMap: { max: "max" } } as Model<any>;
	assert.equal(claudeEffort(defaultConfig(), opus46, "minimal"), undefined);
	assert.equal(claudeEffort(defaultConfig(), opus46, "high"), "high");
	assert.equal(claudeEffort(defaultConfig(), opus46, "off"), undefined);
});

test("runOneShot streams assistant text and surfaces errors without touching session", async () => {
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (() => (async function* () {
			yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "summary ok" }] } };
			yield { type: "result", subtype: "success", is_error: false };
		})()) as any,
	});
	const ok = await collect(engine.stream(model, context([{ role: "user", content: "summarize", timestamp: 1 }]), { cacheRetention: "none" }));
	assert.equal(ok.final.stopReason, "stop");
	assert.equal((ok.final.content[0] as any).text, "summary ok");
	assert.equal(engine.session, undefined);

	const failing = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (() => (async function* () {
			yield { type: "result", subtype: "error_max_turns", is_error: true };
		})()) as any,
	});
	const err = await collect(failing.stream(model, context([{ role: "user", content: "summarize", timestamp: 1 }]), { disableContinuation: true }));
	assert.equal(err.final.stopReason, "error");
	assert.match(err.final.errorMessage ?? "", /error_max_turns/);
});

test("continueQuery pushes steering user messages alongside tool results", async () => {
	const receivedPrompts: any[] = [];
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (({ prompt, options }: any) => {
			let client: Client | undefined;
			const gen = (async function* () {
				const it = (prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
				receivedPrompts.push((await it.next()).value);
				const [ct, st] = InMemoryTransport.createLinkedPair();
				await options.mcpServers.bridge.instance.connect(st);
				client = new Client({ name: "fake-cc", version: "1" });
				await client.connect(ct);
				yield { type: "system", subtype: "init", session_id: "sess-steer", tools: ["mcp__bridge__read"] };
				yield se({ type: "message_start", message: { id: "m1", usage: { input_tokens: 1, output_tokens: 0 } } });
				yield se({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "mcp__bridge__read", input: {} } });
				yield se({ type: "content_block_stop", index: 0 });
				yield se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } });
				yield se({ type: "message_stop" });
				await client.callTool({ name: "read", arguments: {}, _meta: { "claudecode/toolUseId": "t1" } });
				receivedPrompts.push((await it.next()).value);
				yield se({ type: "message_start", message: { id: "m2", usage: { input_tokens: 1, output_tokens: 0 } } });
				yield se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
				yield se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "steered" } });
				yield se({ type: "content_block_stop", index: 0 });
				yield se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
				yield se({ type: "message_stop" });
				yield { type: "result", subtype: "success", is_error: false };
				await client.close();
			})();
			return Object.assign(gen, { interrupt: async () => client?.close().catch(() => {}) });
		}) as any,
	});

	const u1 = { role: "user", content: "start", timestamp: 1 };
	const first = await collect(engine.stream(model, context([u1])));
	const tr = { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 };
	const steer = { role: "user", content: "actually stop after this", timestamp: 3 };
	const second = await collect(engine.stream(model, context([u1, first.final, tr, steer])));
	assert.equal((second.final.content[0] as any).text, "steered");
	assert.equal(receivedPrompts.length, 2);
	assert.deepEqual(receivedPrompts[1].message.content, [{ type: "text", text: "actually stop after this" }]);
});

test("TurnWriter.closeToolCall records argumentsError on malformed or non-object JSON", () => {
	const w = new TurnWriter(model);
	const i1 = w.openToolCall("c1", "read");
	w.appendToolArgs(i1, "{bad json");
	const b1 = w.closeToolCall(i1);
	assert.match(b1.argumentsError ?? "", /not valid JSON/);

	const i2 = w.openToolCall("c2", "read");
	w.appendToolArgs(i2, "[1, 2]");
	const b2 = w.closeToolCall(i2);
	assert.match(b2.argumentsError ?? "", /not a JSON object/);
});

test("child env strips external Anthropic vars by default and applies config.env overrides", async () => {
	const saved = {
		ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
		ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
		ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
		BRIDGE_TEST_KEEP: process.env.BRIDGE_TEST_KEEP,
		BRIDGE_TEST_DROP: process.env.BRIDGE_TEST_DROP,
	};
	process.env.ANTHROPIC_BASE_URL = "https://leaked.example";
	process.env.ANTHROPIC_API_KEY = "sk-leaked";
	process.env.ANTHROPIC_AUTH_TOKEN = "tok-leaked";
	process.env.BRIDGE_TEST_KEEP = "keep";
	process.env.BRIDGE_TEST_DROP = "drop";
	try {
		const captured: Record<string, string | undefined>[] = [];
		const captureQuery = (({ options }: any) => {
			captured.push(options.env);
			return Object.assign((async function* () {
				yield { type: "result", subtype: "success", is_error: false };
			})(), {
				interrupt: async () => {},
				supportedModels: async () => [],
				close: () => {},
			});
		}) as any;

		// Default config strips all three Anthropic vars in main query, one-shot, and model probe.
		const defaultEngine = new ClaudeEngine({ config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {}, query: captureQuery });
		await collect(defaultEngine.stream(model, context([{ role: "user", content: "hi", timestamp: 1 }])));
		await collect(defaultEngine.stream(model, context([{ role: "user", content: "hi", timestamp: 2 }]), { cacheRetention: "none" }));
		await probeClaudeModels({ executable: "/bin/claude", cwd: "/tmp", query: captureQuery });

		assert.equal(captured.length, 3);
		for (const env of captured) {
			assert.equal("ANTHROPIC_BASE_URL" in env, false);
			assert.equal("ANTHROPIC_API_KEY" in env, false);
			assert.equal("ANTHROPIC_AUTH_TOKEN" in env, false);
			assert.equal(env.BRIDGE_TEST_KEEP, "keep");
			assert.equal(env.BRIDGE_TEST_DROP, "drop");
		}

		// config.env applies on top after stripping; empty string removes a variable.
		captured.length = 0;
		const envOverrides = { ANTHROPIC_BASE_URL: "https://proxy.example", BRIDGE_TEST_DROP: "", CUSTOM_VAR: "1" };
		const customConfig = () => ({ ...defaultConfig(), env: envOverrides });
		const customEngine = new ClaudeEngine({ config: customConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {}, query: captureQuery });
		await collect(customEngine.stream(model, context([{ role: "user", content: "hi", timestamp: 3 }])));
		await probeClaudeModels({ executable: "/bin/claude", cwd: "/tmp", env: envOverrides, query: captureQuery });

		assert.equal(captured.length, 2);
		for (const env of captured) {
			assert.equal(env.ANTHROPIC_BASE_URL, "https://proxy.example");
			assert.equal("ANTHROPIC_API_KEY" in env, false);
			assert.equal("ANTHROPIC_AUTH_TOKEN" in env, false);
			assert.equal("BRIDGE_TEST_DROP" in env, false);
			assert.equal(env.CUSTOM_VAR, "1");
			assert.equal(env.BRIDGE_TEST_KEEP, "keep");
		}
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

test("mid-tool CLI exit fails the tool-result turn instead of returning empty stop, and next user turn replays", async () => {
	const calls: { options: any; prompts: any[] }[] = [];
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (({ prompt, options }: any) => {
			const record = { options, prompts: [] as any[] };
			calls.push(record);
			const callIndex = calls.length;
			return Object.assign((async function* () {
				const it = (prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
				record.prompts.push((await it.next()).value);
				if (callIndex === 1) {
					yield { type: "system", subtype: "init", session_id: "sess-crash", tools: ["mcp__bridge__read"] };
					yield se({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 1, output_tokens: 0 } } });
					yield se({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__bridge__read", input: {} } });
					yield se({ type: "content_block_stop", index: 0 });
					yield se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } });
					yield se({ type: "message_stop" });
					// CLI exits unexpectedly before Pi returns the tool result.
					return;
				}
				yield { type: "system", subtype: "init", session_id: "sess-replay", tools: ["mcp__bridge__read"] };
				yield se({ type: "message_start", message: { id: "msg_2", usage: { input_tokens: 1, output_tokens: 0 } } });
				yield se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
				yield se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "recovered" } });
				yield se({ type: "content_block_stop", index: 0 });
				yield se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
				yield se({ type: "message_stop" });
				yield { type: "result", subtype: "success", is_error: false };
			})(), { interrupt: async () => {}, close: () => {} });
		}) as any,
	});

	const u1 = { role: "user", content: "read a.txt", timestamp: 1 };
	const first = await collect(engine.stream(model, context([u1])));
	assert.equal(first.final.stopReason, "toolUse");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(engine.session, undefined);

	const tr = { role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "SECRET_DATA" }], isError: false, timestamp: 2 };
	const second = await collect(engine.stream(model, context([u1, first.final, tr])));
	assert.equal(second.final.stopReason, "error");
	assert.match(second.final.errorMessage ?? "", /exited.*tool results/i);

	// Subsequent user turn replays the transcript including the tool result.
	const u2 = { role: "user", content: "continue", timestamp: 3 };
	const third = await collect(engine.stream(model, context([u1, first.final, tr, second.final, u2])));
	assert.equal(third.final.stopReason, "stop");
	assert.equal(calls.length, 2);
	assert.equal(calls[1].options.resume, undefined);
	assert.match(calls[1].prompts[0].message.content[0].text, /SECRET_DATA/);
});

test("runOneShot fails on is_error even when assistant text exists, avoids reporting 'success', and closes query", async () => {
	let closed = 0;
	const makeEngine = (events: any[]) =>
		new ClaudeEngine({
			config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
			query: (() => Object.assign((async function* () {
				for (const ev of events) yield ev;
			})(), { close: () => { closed++; } })) as any,
		});

	// is_error with assistant text and explicit result error string
	const withTextAndReason = await collect(
		makeEngine([
			{ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "API Error: overloaded" }] } },
			{ type: "result", subtype: "success", is_error: true, result: "API overloaded" },
		]).stream(model, context([{ role: "user", content: "summarize", timestamp: 1 }]), { cacheRetention: "none" }),
	);
	assert.equal(withTextAndReason.final.stopReason, "error");
	assert.match(withTextAndReason.final.errorMessage ?? "", /API overloaded/);

	// is_error with subtype "success" and no result text must not report "Claude Code: success"
	const noReason = await collect(
		makeEngine([
			{ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "partial" }] } },
			{ type: "result", subtype: "success", is_error: true, result: "" },
		]).stream(model, context([{ role: "user", content: "summarize", timestamp: 2 }]), { cacheRetention: "none" }),
	);
	assert.equal(noReason.final.stopReason, "error");
	assert.doesNotMatch(noReason.final.errorMessage ?? "", /Claude Code: success$/);

	// normal success also closes the query
	const ok = await collect(
		makeEngine([
			{ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } },
			{ type: "result", subtype: "success", is_error: false },
		]).stream(model, context([{ role: "user", content: "summarize", timestamp: 3 }]), { cacheRetention: "none" }),
	);
	assert.equal(ok.final.stopReason, "stop");
	assert.equal(closed, 3);
});

test("abort during await active.ended does not spawn a new query", async () => {
	let queryCount = 0;
	let releaseFirst!: () => void;
	const firstDone = new Promise<void>((r) => (releaseFirst = r));
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (() => {
			queryCount++;
			return Object.assign((async function* () {
				yield { type: "system", subtype: "init", session_id: "s1", tools: ["mcp__bridge__read"] };
				await firstDone;
			})(), { interrupt: async () => {}, close: () => {} });
		}) as any,
	});

	const firstP = collect(engine.stream(model, context([{ role: "user", content: "first", timestamp: 1 }])));
	await new Promise((r) => setTimeout(r, 10));

	const ac = new AbortController();
	const secondP = collect(engine.stream(model, context([{ role: "user", content: "second", timestamp: 2 }]), { signal: ac.signal }));
	// Abort while second turn is awaiting first query's exit.
	ac.abort();
	releaseFirst();

	const [first, second] = await Promise.all([firstP, secondP]);
	assert.equal(first.final.stopReason, "aborted");
	assert.equal(second.final.stopReason, "aborted");
	assert.equal(queryCount, 1);
});

test("overlapping stream() calls while stopping a query supersede without leaking a query", async () => {
	let queryCount = 0;
	let releaseFirst!: () => void;
	const firstDone = new Promise<void>((r) => (releaseFirst = r));
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (({ prompt }: any) => {
			const idx = ++queryCount;
			return Object.assign((async function* () {
				const it = (prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
				const firstPrompt = (await it.next()).value;
				yield { type: "system", subtype: "init", session_id: `s${idx}`, tools: ["mcp__bridge__read"] };
				if (idx === 1) {
					await firstDone;
					return;
				}
				const text = firstPrompt.message.content.at(-1).text;
				yield se({ type: "message_start", message: { id: `m${idx}`, usage: { input_tokens: 1, output_tokens: 0 } } });
				yield se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
				yield se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `reply:${text}` } });
				yield se({ type: "content_block_stop", index: 0 });
				yield se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
				yield se({ type: "message_stop" });
				yield { type: "result", subtype: "success", is_error: false };
			})(), { interrupt: async () => {}, close: () => {} });
		}) as any,
	});

	const firstP = collect(engine.stream(model, context([{ role: "user", content: "u1", timestamp: 1 }])));
	await new Promise((r) => setTimeout(r, 10));

	const secondP = collect(engine.stream(model, context([{ role: "user", content: "u2", timestamp: 2 }])));
	const thirdP = collect(engine.stream(model, context([{ role: "user", content: "u3", timestamp: 3 }])));
	releaseFirst();

	const [first, second, third] = await Promise.all([firstP, secondP, thirdP]);
	assert.equal(first.final.stopReason, "aborted");
	assert.equal(second.final.stopReason, "aborted");
	assert.equal(third.final.stopReason, "stop");
	assert.equal((third.final.content[0] as any).text, "reply:u3");
	assert.equal(queryCount, 2);
});

test("interrupt force-closes a hung or failing CLI and consume finally closes the query", async () => {
	let hungClosed = 0;
	const hungEngine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		interruptTimeoutMs: 25,
		query: (() => {
			let finish!: () => void;
			const wait = new Promise<void>((r) => (finish = r));
			return Object.assign((async function* () {
				yield { type: "system", subtype: "init", session_id: "s-hung", tools: ["mcp__bridge__read"] };
				await wait;
			})(), {
				// interrupt() never resolves
				interrupt: () => new Promise<void>(() => {}),
				close: () => {
					hungClosed++;
					finish();
				},
			});
		}) as any,
	});
	const hungTurn = collect(hungEngine.stream(model, context([{ role: "user", content: "hi", timestamp: 1 }])));
	await new Promise((r) => setTimeout(r, 10));
	await hungEngine.cancel("test timeout");
	assert.equal((await hungTurn).final.stopReason, "aborted");
	assert.equal(hungClosed, 1);

	// q.interrupt() rejecting immediately triggers q.close()
	let errClosed = 0;
	const errEngine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		interruptTimeoutMs: 5_000,
		query: (() => {
			let finish!: () => void;
			const wait = new Promise<void>((r) => (finish = r));
			return Object.assign((async function* () {
				yield { type: "system", subtype: "init", session_id: "s-err", tools: ["mcp__bridge__read"] };
				await wait;
			})(), {
				interrupt: async () => { throw new Error("control channel closed"); },
				close: () => {
					errClosed++;
					finish();
				},
			});
		}) as any,
	});
	const errTurn = collect(errEngine.stream(model, context([{ role: "user", content: "hi", timestamp: 2 }])));
	await new Promise((r) => setTimeout(r, 10));
	await errEngine.cancel("test error");
	assert.equal((await errTurn).final.stopReason, "aborted");
	assert.equal(errClosed, 1);

	// consume() finally calls close() on normal completion and violation
	let normalClosed = 0;
	const normalEngine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (() => Object.assign((async function* () {
			yield { type: "system", subtype: "init", session_id: "s-ok", tools: ["Bash"] };
		})(), { interrupt: async () => {}, close: () => { normalClosed++; } })) as any,
	});
	const violationTurn = await collect(normalEngine.stream(model, context([{ role: "user", content: "hi", timestamp: 3 }])));
	assert.equal(violationTurn.final.stopReason, "error");
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(normalClosed, 1);
});
