// Adapter from Pi's ExtensionToolContext to the MCP bridge's ToolHost (used by the subagent tool).
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type BridgedContentBlock, type ToolHost, toInputSchema } from "./mcp-bridge.ts";

export function piToolHost(ctx: ExtensionToolContext): ToolHost {
	return {
		tools() {
			return ctx.tools.map((t) => ({
				name: t.name,
				description: t.description,
				inputSchema: toInputSchema(t.parameters),
			}));
		},
		async execute(name, args, signal) {
			const outcome = await ctx.executeTool(name, args, { signal });
			const content: BridgedContentBlock[] = (outcome.result?.content ?? []).map((b) =>
				b.type === "image"
					? { type: "image", data: b.data, mimeType: b.mimeType }
					: { type: "text", text: b.text },
			);
			return {
				content: content.length ? content : [{ type: "text", text: "" }],
				...(outcome.isError ? { isError: true } : {}),
			};
		},
	};
}
