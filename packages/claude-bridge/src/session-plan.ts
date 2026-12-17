// Decides how a new engine query relates to Pi's history. Engine-neutral.
import type { UserMessage } from "@earendil-works/pi-ai";
import { type ConversationMessage, fingerprint } from "./pi-convert.ts";

/** What the bridge knows an engine session already holds. */
export interface EngineSession {
	sessionId: string;
	/** Number of Pi conversation messages the engine session covers. */
	cursor: number;
	/** fingerprint() of those messages. */
	fingerprint: string;
	/** responseIds of the assistant messages the last query produced (Pi appends them after `cursor`). */
	assistantIds: string[];
	/** Tool call ids of the last query; Pi may append their (aborted) results after `cursor`. */
	toolCallIds: string[];
}

export type TurnPlan =
	| { kind: "resume"; sessionId: string; prompt: UserMessage[] }
	| { kind: "fresh"; prompt: UserMessage[] }
	| { kind: "replay"; history: ConversationMessage[]; prompt: UserMessage[]; reason: string }
	| { kind: "nothing" };

/** An aborted or failed reply with nothing in it (Pi writes these itself on abort). */
function isEmptyFailure(m: ConversationMessage): boolean {
	return m.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error") && !m.content.some((b) => b.type === "text" || b.type === "toolCall");
}

export function trailingUserStart(msgs: readonly ConversationMessage[]): number {
	let i = msgs.length;
	while (i > 0 && msgs[i - 1].role === "user") i--;
	return i;
}

export function planTurn(msgs: readonly ConversationMessage[], session: EngineSession | undefined): TurnPlan {
	const runStart = trailingUserStart(msgs);
	const prompt = msgs.slice(runStart) as UserMessage[];
	if (!prompt.length) return { kind: "nothing" };
	const head = msgs.slice(0, runStart);
	if (!session) return head.length ? { kind: "replay", history: head, prompt, reason: "no engine session for this history" } : { kind: "fresh", prompt };

	if (session.cursor > head.length || fingerprint(msgs.slice(0, session.cursor)) !== session.fingerprint) {
		return { kind: "replay", history: head, prompt, reason: "Pi history changed under the engine session" };
	}
	const assistants = new Set(session.assistantIds);
	const tools = new Set(session.toolCallIds);
	for (const m of head.slice(session.cursor)) {
		const known =
			(m.role === "assistant" && ((!!m.responseId && assistants.has(m.responseId)) || isEmptyFailure(m))) || (m.role === "toolResult" && m.isError && tools.has(m.toolCallId));
		if (!known) return { kind: "replay", history: head, prompt, reason: `unexpected ${m.role} message after the engine session` };
	}
	return { kind: "resume", sessionId: session.sessionId, prompt };
}
