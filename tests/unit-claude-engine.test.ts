// Drives ClaudeEngine with a fake Agent SDK query() that talks to the bridge's
// real in-process MCP server through an MCP client.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, AssistantMessageEvent, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ClaudeEngine } from "../src/claude/engine.ts";
import { defaultConfig } from "../src/config.ts";
import type { EngineSession } from "../src/session-plan.ts";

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
		const gen = (async function* () {
			const it = (prompt as AsyncIterable<any>)[Symbol.asyncIterator]();
			record.prompts.push((await it.next()).value);
			const [ct, st] = InMemoryTransport.createLinkedPair();
			await options.mcpServers.bridge.instance.connect(st);
			const client = new Client({ name: "fake-cc", version: "1" });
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
		return Object.assign(gen, { interrupt: async () => {} });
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
});

test("a non-Pi tool in init stops the turn", async () => {
	const engine = new ClaudeEngine({
		config: defaultConfig, executable: () => "/bin/claude", cwd: () => "/tmp", onSession: () => {},
		query: (() => Object.assign((async function* () {
			yield { type: "system", subtype: "init", session_id: "s", tools: ["Bash", "mcp__bridge__read"] };
		})(), { interrupt: async () => {} })) as any,
	});
	const r = await collect(engine.stream(model, context([{ role: "user", content: "hi", timestamp: 1 }])));
	assert.equal(r.final.stopReason, "error");
	assert.match(r.final.errorMessage ?? "", /non-Pi tools: Bash/);
});
