// Small helpers for building Pi assistant messages and event streams.
import { type AssistantMessage, type AssistantMessageEventStream, createAssistantMessageEventStream, type Model, type Usage } from "@earendil-works/pi-ai";
import { BRIDGE_API, PROVIDER_ID } from "./models.ts";

export function zeroUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

export function newAssistantMessage(model: Model<any>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: BRIDGE_API,
		provider: PROVIDER_ID,
		model: model.id,
		usage: zeroUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

/** A stream that fails before `start`: request setup did not succeed. */
export function errorStream(model: Model<any>, message: string, reason: "error" | "aborted" = "error"): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const msg = newAssistantMessage(model);
	msg.stopReason = reason;
	msg.errorMessage = message;
	stream.push({ type: "error", reason, error: msg });
	stream.end();
	return stream;
}
