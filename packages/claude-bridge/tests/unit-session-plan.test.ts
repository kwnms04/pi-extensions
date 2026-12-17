import assert from "node:assert/strict";
import { test } from "node:test";
import { type ConversationMessage, fingerprint } from "../src/pi-convert.ts";
import { type EngineSession, planTurn } from "../src/session-plan.ts";

const user = (t: number, text = "u"): ConversationMessage => ({ role: "user", content: text, timestamp: t });
const asst = (t: number, responseId: string): ConversationMessage =>
	({ role: "assistant", content: [{ type: "text", text: "a" }], api: "pi-bridge", provider: "bridge", model: "claude-x", usage: {} as any, stopReason: "stop", timestamp: t, responseId }) as ConversationMessage;
const result = (t: number, id: string): ConversationMessage => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [], isError: true, timestamp: t }) as ConversationMessage;

function session(msgs: ConversationMessage[], extra: Partial<EngineSession> = {}): EngineSession {
	return { sessionId: "s1", cursor: msgs.length, fingerprint: fingerprint(msgs), assistantIds: ["r1"], toolCallIds: [], ...extra };
}

test("fresh conversation", () => {
	assert.equal(planTurn([user(1)], undefined).kind, "fresh");
});

test("resume after our final assistant message", () => {
	const covered = [user(1)];
	const plan = planTurn([...covered, asst(2, "r1"), user(3, "next")], session(covered));
	assert.equal(plan.kind, "resume");
	assert.deepEqual(plan.kind === "resume" && plan.prompt.map((m) => m.content), ["next"]);
});

test("several queued user messages become one prompt", () => {
	const covered = [user(1)];
	const plan = planTurn([...covered, asst(2, "r1"), user(3, "a"), user(4, "b")], session(covered));
	assert.equal(plan.kind === "resume" && plan.prompt.length, 2);
});

test("aborted tool results of the last query are skipped", () => {
	const covered = [user(1)];
	const plan = planTurn([...covered, asst(2, "r1"), result(3, "t1"), user(4)], session(covered, { toolCallIds: ["t1"] }));
	assert.equal(plan.kind, "resume");
});

test("successful tool results after the cursor force a replay", () => {
	const covered = [user(1)];
	const okResult = { ...result(3, "t1"), isError: false } as ConversationMessage;
	const plan = planTurn([...covered, asst(2, "r1"), okResult, user(4)], session(covered, { toolCallIds: ["t1"] }));
	assert.equal(plan.kind, "replay");
});

test("Pi's own empty aborted reply is skipped", () => {
	const covered = [user(1)];
	const piAborted = { role: "assistant", content: [], api: "pi-bridge", provider: "bridge", model: "claude-x", usage: {} as any, stopReason: "aborted", errorMessage: "This operation was aborted", timestamp: 4 } as ConversationMessage;
	const plan = planTurn([...covered, asst(2, "r1"), result(3, "t1"), piAborted, user(5)], session(covered, { toolCallIds: ["t1"] }));
	assert.equal(plan.kind, "resume");
});

test("another model's reply forces a replay", () => {
	const covered = [user(1)];
	const plan = planTurn([...covered, asst(2, "r1"), user(3), asst(4, "gemini"), user(5)], session([...covered, asst(2, "r1"), user(3)]));
	assert.equal(plan.kind, "replay");
});

test("rewritten history (compaction / tree) forces a replay", () => {
	const covered = [user(1), asst(2, "r0"), user(3)];
	const plan = planTurn([user(10, "summary"), asst(11, "r1"), user(12)], session(covered));
	assert.equal(plan.kind, "replay");
});

test("history without an engine session is replayed", () => {
	const plan = planTurn([user(1), asst(2, "x"), user(3)], undefined);
	assert.equal(plan.kind, "replay");
	assert.equal(plan.kind === "replay" && plan.history.length, 2);
});

test("nothing to send when the transcript ends with a tool result", () => {
	assert.equal(planTurn([user(1), asst(2, "r1"), result(3, "t")], undefined).kind, "nothing");
});

test("fingerprint distinguishes equal-length content edits at the same timestamp", () => {
	assert.notEqual(fingerprint([user(1, "abcd")]), fingerprint([user(1, "wxyz")]));
});
