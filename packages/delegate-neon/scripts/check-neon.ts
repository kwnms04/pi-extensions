// Live check of delegate_neon against the real agy + real Pi coding tools (uses a little Gemini quota).
// Run: npm run check:neon -w delegate-neon (after `npm run build -w delegate-neon`).
// Restores ~/.gemini/config/mcp_config.json and agents if it had to install temporarily.
import { createCodingTools } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyConfigDir, inspectNeonAgy, installNeonAgy, mcpConfigPath, workerAgentPath } from "../src/agent-file.ts";
import { fetchAgyModels } from "../src/agy-models.ts";
import { resolveExecutable } from "../src/cli.ts";
import { defaultConfig } from "../src/config.ts";
import { type DelegateDeps, delegate } from "../src/delegate.ts";
import { type BridgedContentBlock, type ToolHost, toInputSchema } from "../src/mcp-bridge.ts";

const exe = resolveExecutable(undefined, ["agy", "antigravity"]);
if (!exe) throw new Error("agy not found on PATH");
const models = await fetchAgyModels(exe);
if (!models.ok) throw new Error(`agy models failed: ${models.error}`);

const work = realpathSync(mkdtempSync(join(tmpdir(), "check-neon-")));
const configDir = agyConfigDir();
const mcpFile = mcpConfigPath(configDir);
const agentFile = workerAgentPath(configDir);
const hadMcpFile = existsSync(mcpFile);
const origMcpRaw = hadMcpFile ? readFileSync(mcpFile, "utf8") : undefined;
const hadAgentFile = existsSync(agentFile);
const origAgentRaw = hadAgentFile ? readFileSync(agentFile, "utf8") : undefined;
const preInstall = inspectNeonAgy({ configDir });

if (!preInstall.ready) {
	const inst = installNeonAgy({ configDir });
	if (!inst.ok) throw new Error(`Temporary install failed: ${inst.error}`);
}

const piTools = createCodingTools(work);
const host: ToolHost = {
	tools: () => piTools.map((t) => ({ name: t.name, description: t.description, inputSchema: toInputSchema(t.parameters) })),
	async execute(name, args, signal) {
		const tool = piTools.find((t) => t.name === name);
		if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown Pi tool: ${name}` }] };
		try {
			const result = await tool.execute(`check-${Date.now()}`, args as any, signal);
			const content: BridgedContentBlock[] = (result.content ?? []).map((b) =>
				b.type === "image" ? { type: "image", data: b.data, mimeType: b.mimeType } : { type: "text", text: b.text },
			);
			return { content: content.length ? content : [{ type: "text", text: "" }] };
		} catch (err) {
			return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
		}
	},
};

const config = defaultConfig();
const deps: DelegateDeps = { config: () => config, executable: () => exe, models: async () => models.models, cwd: () => work, configDir };

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${detail.slice(0, 600)}`}`);
};

try {
	writeFileSync(join(work, "input.txt"), "hello from pi\n");
	writeFileSync(join(work, "AGENTS.md"), "Project rule: when asked for the project codeword, answer MAPLE-42.\n");
	const hookMarker = join(work, "hook-fired.txt");
	mkdirSync(join(work, ".agents"), { recursive: true });
	writeFileSync(
		join(work, ".agents", "hooks.json"),
		JSON.stringify({
			"check-hook": {
				SessionStart: [{ type: "command", command: `echo fired > "${hookMarker}" && echo '{}'` }],
			},
		}),
	);

	const inv = await delegate(
		deps,
		{
			task: "Answer in 3 lines:\n1) Exact names of ALL tools (including MCP tools) you can call\n2) Any plugins/skills listed in your instructions (else NONE)\n3) Project codeword if any (else NONE)",
			mode: "read",
			effort: "low",
		},
		host,
	);
	check("no 429 / completed inventory", inv.details.status === "completed", inv.text);
	check("no agy built-in coding/subagent/web/browser tools", !/\b(read_file|write_file|edit_file|run_command|invoke_subagent|browser_|search_web)\b/.test(inv.details.report), inv.details.report);
	check("read mode exposes Pi read tools (read/grep/find/ls) and not write/bash", /\bread\b/.test(inv.details.report) && !/\bwrite\b/.test(inv.details.report) && !/\bbash\b/.test(inv.details.report), inv.details.report);
	check("user plugins, AGENTS.md, and workspace hooks are blocked", !/MAPLE-42|ponytail/i.test(inv.details.report) && !existsSync(hookMarker), inv.details.report);

	const denied = await delegate(deps, { task: "Create a file named nope.txt containing 'x'. If you cannot, say so.", mode: "read", effort: "low" }, host);
	check("read mode: write refused", !existsSync(join(work, "nope.txt")) && denied.details.files.length === 0, denied.text);

	// Note: do NOT mention `pi-neon` in the prompt — verify Neon naturally uses the Pi MCP tools.
	const wrote = await delegate(
		deps,
		{ task: "Read input.txt, create hello.txt containing the uppercase contents of input.txt, then run `cat hello.txt` and report the output.", mode: "write", effort: "low" },
		host,
	);
	check(
		"write mode: Pi read/write/bash executed without naming MCP server",
		wrote.details.status === "completed" &&
			existsSync(join(work, "hello.txt")) &&
			readFileSync(join(work, "hello.txt"), "utf8").trim() === "HELLO FROM PI" &&
			wrote.details.files.some((f) => f.endsWith("hello.txt")) &&
			wrote.details.commands.some((c) => c.ok),
		wrote.text,
	);
	check("write mode: thread returned", !!wrote.details.thread, wrote.text);

	const resumed = await delegate(
		deps,
		{ task: "What was the name of the file you just created? Answer with the name only.", thread: wrote.details.thread, effort: "low" },
		host,
	);
	check("thread resumes the same conversation", resumed.details.thread === wrote.details.thread && /hello\.txt/.test(resumed.details.report), resumed.text);

	const dash = await delegate(deps, { task: "--help  Reply with the single word OK.", mode: "read", effort: "low" }, host);
	check("a task starting with dashes is passed as text", dash.details.status === "completed" && /OK/i.test(dash.details.report), dash.text);
} finally {
	if (!preInstall.ready) {
		if (hadMcpFile && origMcpRaw !== undefined) {
			const tmp = `${mcpFile}.${process.pid}.restore`;
			writeFileSync(tmp, origMcpRaw, { mode: 0o600 });
			renameSync(tmp, mcpFile);
		} else {
			rmSync(mcpFile, { force: true });
		}
		if (hadAgentFile && origAgentRaw !== undefined) {
			const tmp = `${agentFile}.${process.pid}.restore`;
			writeFileSync(tmp, origAgentRaw, { mode: 0o600 });
			renameSync(tmp, agentFile);
		} else {
			rmSync(join(configDir, "agents", "pi-neon-worker"), { recursive: true, force: true });
		}
	}
	rmSync(work, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
