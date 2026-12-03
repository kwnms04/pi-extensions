// Engine-neutral views of Pi's transcript.
import type { AssistantMessage, ImageContent, Message, TextContent, Tool, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";

export type ConversationMessage = Exclude<Message, { role: "system" }>;

/** Pi's transcript without its system messages (prompt and tool declarations). */
export function conversation(messages: readonly { role: string }[]): ConversationMessage[] {
	return messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as ConversationMessage[];
}

/** Stable identity of a message prefix. Pi deep-copies messages per call, so compare by role + timestamp + content size. */
export function fingerprint(messages: readonly ConversationMessage[]): string {
	const h = createHash("sha256");
	for (const m of messages) {
		const size = JSON.stringify(m.content).length;
		h.update(`${m.role}:${m.timestamp}:${size}|`);
	}
	return h.digest("hex").slice(0, 32);
}

export function userBlocks(m: UserMessage): (TextContent | ImageContent)[] {
	return typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
}

/** Index of the first message after the last assistant message. */
export function afterLastAssistant(messages: readonly ConversationMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "assistant") return i + 1;
	return 0;
}

/** Tool results and user messages that follow the last assistant message. */
export function trailingInput(messages: readonly ConversationMessage[]): { results: ToolResultMessage[]; users: UserMessage[] } {
	const tail = messages.slice(afterLastAssistant(messages));
	return {
		results: tail.filter((m): m is ToolResultMessage => m.role === "toolResult"),
		users: tail.filter((m): m is UserMessage => m.role === "user"),
	};
}

/** JSON Schema for a Pi tool, without TypeBox's non-enumerable metadata. */
export function toolInputSchema(tool: Tool): Record<string, unknown> {
	const schema = JSON.parse(JSON.stringify(tool.parameters ?? {}));
	return schema && typeof schema === "object" && schema.type === "object" ? schema : { type: "object", properties: {} };
}

export interface McpToolResult {
	[key: string]: unknown;
	content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	isError?: boolean;
}

export function toMcpResult(result: ToolResultMessage): McpToolResult {
	const content: McpToolResult["content"] = result.content.map((b) => (b.type === "image" ? { type: "image", data: b.data, mimeType: b.mimeType } : { type: "text", text: b.text }));
	return { content: content.length ? content : [{ type: "text", text: "" }], ...(result.isError ? { isError: true } : {}) };
}

export function mcpError(text: string): McpToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

function blockText(blocks: (TextContent | ImageContent)[]): string {
	return blocks.map((b) => (b.type === "text" ? b.text : `[image ${b.mimeType}]`)).join("\n");
}

function assistantText(m: AssistantMessage): string {
	const parts: string[] = [];
	for (const b of m.content) {
		if (b.type === "text" && b.text.trim()) parts.push(b.text);
		else if (b.type === "toolCall") parts.push(`[tool call ${b.name} ${JSON.stringify(b.arguments)}]`);
	}
	return parts.join("\n");
}

/**
 * Plain-text rendering of a conversation, for an engine that has to start a
 * fresh session from Pi's history. Thinking is dropped; images become markers.
 */
export function transcriptText(messages: readonly ConversationMessage[]): string {
	const out: string[] = [];
	for (const m of messages) {
		if (m.role === "user") out.push(`<user>\n${blockText(userBlocks(m))}\n</user>`);
		else if (m.role === "assistant") {
			const text = assistantText(m);
			if (text) out.push(`<assistant>\n${text}\n</assistant>`);
		} else out.push(`<tool_result name="${m.toolName}"${m.isError ? ' error="true"' : ""}>\n${blockText(m.content)}\n</tool_result>`);
	}
	return out.join("\n\n");
}
