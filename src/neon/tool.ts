// The `delegate_neon` Pi tool: wiring between Pi and delegate().
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type DelegateDeps, delegate, type Delegation } from "./delegate.ts";

export const TOOL_NAME = "delegate_neon";

const GUIDELINES = [
	"Delegate implementation to delegate_neon by default. Do the work yourself only when it is trivial and cheaper than writing the task (a one-line fix, a rename).",
	"Neon does not see this conversation. Write a complete task: the goal, the relevant files, constraints, and how you will judge it done.",
	'Use mode "read" for investigation and review (nothing can change), and "write" (the default) for implementation. Pass the returned thread id to continue the same Neon conversation; leave it out for unrelated work.',
	"After a write delegation, verify the result yourself: read the changed files or run the tests before reporting the work as done. The report from Neon is a claim, the file list and command results are what the bridge observed.",
];

export function registerNeonTool(pi: ExtensionAPI, deps: DelegateDeps): void {
	if (!deps.config().neon.enabled || !deps.executable()) return;
	pi.registerTool({
		name: TOOL_NAME,
		label: "Delegate to Neon",
		description:
			"Hand a task to Gemini Neon, which works in the same folder with its own coding tools and returns its final report plus the files it modified, the commands it ran and a thread id. Runs one delegation at a time.",
		promptSnippet: "Delegate implementation or investigation to Gemini Neon (agy)",
		promptGuidelines: GUIDELINES,
		parameters: Type.Object({
			task: Type.String({ description: "Complete, self-contained instructions for Neon." }),
			mode: Type.Optional(Type.Union([Type.Literal("read"), Type.Literal("write")], { description: '"read": no file changes or commands. "write" (default): may edit files and run commands.' })),
			effort: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh")], { description: "Thinking level; defaults to the configured one." })),
			thread: Type.Optional(Type.String({ description: "Thread id from an earlier delegation, to continue that Neon conversation." })),
		}),
		executionMode: "sequential",
		async execute(_id, params, signal, onUpdate) {
			const r = await delegate(deps, params, signal, (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} as Delegation }));
			return { content: [{ type: "text", text: r.text }], details: r.details, isError: r.isError };
		},
	});
}
