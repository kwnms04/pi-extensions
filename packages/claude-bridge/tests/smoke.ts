// Manual smoke test against the real `claude` CLI (2 short turns).
// Run via: npm run test:smoke -w claude-bridge
import assert from "node:assert/strict";
import type { AssistantMessage, AssistantMessageEvent, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { claudeAuthStatus, resolveExecutable } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { ClaudeEngine } from "../src/engine.ts";

const model = {
	id: "claude-haiku-4-5",
	name: "Haiku 4.5",
	api: "pi-bridge",
	provider: "bridge",
	baseUrl: "pi-bridge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_000,
} as Model<any>;

const echoTool = {
	name: "echo",
	description: "Returns a fixed secret token for smoke testing.",
	parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
};

async function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessage> {
	let final!: AssistantMessage;
	for await (const e of stream) {
		if (e.type === "done") final = e.message;
		if (e.type === "error") final = e.error;
	}
	return final;
}

const textOf = (m: AssistantMessage) => m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");

const { config } = loadConfig();
const exe = resolveExecutable(config.executable, ["claude"]);
if (!exe) {
	console.log("SKIP: claude executable not found.");
	process.exit(0);
}
const auth = await claudeAuthStatus(exe);
if (!auth?.loggedIn) {
	console.log("SKIP: claude CLI is not logged in.");
	process.exit(0);
}

const makeEngine = () => new ClaudeEngine({ config: () => config, executable: () => exe, cwd: () => process.cwd(), onSession: () => {} });
const ctx = (tools: unknown[], messages: unknown[]) => ({ messages: [{ role: "system", content: "Be concise.", toolsAdded: tools }, ...messages] }) as TranscriptContext;

// 1. Simple turn
const e1 = makeEngine();
try {
	const r = await collect(e1.stream(model, ctx([], [{ role: "user", content: "Reply with exactly PONG and nothing else.", timestamp: Date.now() }])));
	assert.equal(r.stopReason, "stop", r.errorMessage);
	assert.match(textOf(r), /PONG/i);
	console.log("PASS: simple turn");
} finally {
	await e1.cancel("smoke done");
}

// 2. Tool round trip
const e2 = makeEngine();
try {
	const u = { role: "user", content: 'Call the echo tool with msg="hi" and reply with only the exact string it returns.', timestamp: Date.now() };
	const first = await collect(e2.stream(model, ctx([echoTool], [u])));
	assert.equal(first.stopReason, "toolUse", first.errorMessage);
	const call = first.content.find((b) => b.type === "toolCall") as { id: string; name: string } | undefined;
	assert.equal(call?.name, "echo");
	const tr = { role: "toolResult", toolCallId: call!.id, toolName: "echo", content: [{ type: "text", text: "SMOKE_TOKEN_9471" }], isError: false, timestamp: Date.now() };
	const second = await collect(e2.stream(model, ctx([echoTool], [u, first, tr])));
	assert.equal(second.stopReason, "stop", second.errorMessage);
	assert.match(textOf(second), /SMOKE_TOKEN_9471/);
	console.log("PASS: tool round trip");
} finally {
	await e2.cancel("smoke done");
}
