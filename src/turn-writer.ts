// Builds one Pi assistant message and its event stream. Engine-neutral: the
// Claude and agy engines both drive a TurnWriter per Pi provider call.
import { type AssistantMessage, type AssistantMessageEventStream, createAssistantMessageEventStream, type Model, type TextContent, type ThinkingContent, type ToolCall, type Usage } from "@earendil-works/pi-ai";
import { newAssistantMessage } from "./stream-util.ts";

export class TurnWriter {
	readonly stream: AssistantMessageEventStream = createAssistantMessageEventStream();
	readonly msg: AssistantMessage;
	private started = false;
	private closed = false;
	private toolArgs = new Map<number, string>();

	constructor(readonly model: Model<any>) {
		this.msg = newAssistantMessage(model);
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get hasContent(): boolean {
		return this.msg.content.length > 0;
	}

	start(): void {
		if (this.started || this.closed) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.msg });
	}

	openText(): number {
		this.start();
		const block: TextContent = { type: "text", text: "" };
		const index = this.msg.content.push(block) - 1;
		this.stream.push({ type: "text_start", contentIndex: index, partial: this.msg });
		return index;
	}

	appendText(index: number, delta: string): void {
		const block = this.msg.content[index] as TextContent;
		block.text += delta;
		this.stream.push({ type: "text_delta", contentIndex: index, delta, partial: this.msg });
	}

	closeText(index: number): void {
		const block = this.msg.content[index] as TextContent;
		this.stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.msg });
	}

	openThinking(redacted = false, signature?: string): number {
		this.start();
		const block: ThinkingContent = { type: "thinking", thinking: "", ...(redacted ? { redacted: true } : {}), ...(signature ? { thinkingSignature: signature } : {}) };
		const index = this.msg.content.push(block) - 1;
		this.stream.push({ type: "thinking_start", contentIndex: index, partial: this.msg });
		return index;
	}

	appendThinking(index: number, delta: string): void {
		const block = this.msg.content[index] as ThinkingContent;
		block.thinking += delta;
		this.stream.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.msg });
	}

	setThinkingSignature(index: number, signature: string): void {
		const block = this.msg.content[index] as ThinkingContent;
		block.thinkingSignature = (block.thinkingSignature ?? "") + signature;
	}

	closeThinking(index: number): void {
		const block = this.msg.content[index] as ThinkingContent;
		this.stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: this.msg });
	}

	openToolCall(id: string, name: string): number {
		this.start();
		const block: ToolCall = { type: "toolCall", id, name, arguments: {} };
		const index = this.msg.content.push(block) - 1;
		this.toolArgs.set(index, "");
		this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.msg });
		return index;
	}

	appendToolArgs(index: number, delta: string): void {
		this.toolArgs.set(index, (this.toolArgs.get(index) ?? "") + delta);
		this.stream.push({ type: "toolcall_delta", contentIndex: index, delta, partial: this.msg });
	}

	/** Close a tool call; `args` overrides the streamed JSON when the engine already has it parsed. */
	closeToolCall(index: number, args?: Record<string, unknown>): ToolCall {
		const block = this.msg.content[index] as ToolCall;
		if (args) block.arguments = args as ToolCall["arguments"];
		else {
			const raw = this.toolArgs.get(index) ?? "";
			try {
				const parsed = raw.trim() ? JSON.parse(raw) : {};
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) block.arguments = parsed;
				else block.argumentsError = `Tool arguments are not a JSON object: ${raw}`;
			} catch {
				block.argumentsError = `Tool arguments are not valid JSON: ${raw}`;
			}
		}
		this.toolArgs.delete(index);
		this.stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: this.msg });
		return block;
	}

	toolCalls(): ToolCall[] {
		return this.msg.content.filter((b): b is ToolCall => b.type === "toolCall");
	}

	setUsage(usage: Partial<Omit<Usage, "cost" | "totalTokens">>): void {
		Object.assign(this.msg.usage, usage);
		const u = this.msg.usage;
		u.totalTokens = u.input + u.output + u.cacheRead + u.cacheWrite;
	}

	finish(reason: "stop" | "length" | "toolUse"): void {
		if (this.closed) return;
		this.start();
		this.closed = true;
		this.msg.stopReason = reason;
		this.stream.push({ type: "done", reason, message: this.msg });
		this.stream.end();
	}

	fail(reason: "error" | "aborted", message: string): void {
		if (this.closed) return;
		this.closed = true;
		this.msg.stopReason = reason;
		this.msg.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.msg });
		this.stream.end();
	}
}
