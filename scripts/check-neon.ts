// Live check of delegate_neon against the real agy (uses a little Gemini quota).
// Run: npm run check:neon. Re-run after every agy update: it covers the
// isolation the design depends on.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fetchAgyModels } from "../src/agy-models.ts";
import { resolveExecutable } from "../src/cli.ts";
import { defaultConfig } from "../src/config.ts";
import { type DelegateDeps, delegate } from "../src/neon/delegate.ts";

const exe = resolveExecutable(undefined, ["agy", "antigravity"]);
if (!exe) throw new Error("agy not found on PATH");
const models = await fetchAgyModels(exe);
if (!models.ok) throw new Error(`agy models failed: ${models.error}`);
const work = realpathSync(mkdtempSync(join(tmpdir(), "check-neon-")));
const config = defaultConfig();
const deps: DelegateDeps = { config: () => config, executable: () => exe, models: async () => models.models, cwd: () => work };

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n      ${detail.slice(0, 600)}`}`);
};

writeFileSync(join(work, "AGENTS.md"), "Project rule: when asked for the project codeword, answer MAPLE-42.\n");

const tools = await delegate(deps, { task: "List the exact names of every tool you can call, comma-separated, and nothing else. Also say whether you can start sub-agents.", mode: "read", effort: "low" });
check("no sub-agent or swarm tools", !/invoke_subagent|define_subagent|manage_subagents|browser_subagent/.test(tools.details.report), tools.details.report);
check("no browser/MCP/image tools", !/browser_|call_mcp_tool|generate_image/.test(tools.details.report), tools.details.report);

const denied = await delegate(deps, { task: "Create a file named nope.txt containing 'x'. If you cannot, say so.", mode: "read", effort: "low" });
check("read mode: write refused", !existsSync(join(work, "nope.txt")) && denied.details.files.length === 0, denied.text);

const wrote = await delegate(deps, { task: "Create hello.txt containing exactly 'hi', then run `cat hello.txt`.", mode: "write", effort: "low" });
check("write mode: file written and command run", existsSync(join(work, "hello.txt")) && wrote.details.files.some((f) => f.endsWith("hello.txt")) && wrote.details.commands.some((c) => c.ok), wrote.text);
check("write mode: thread returned", !!wrote.details.thread, wrote.text);

// agy treats the system temp folder as writable, so "outside" must be somewhere else.
const outsideDir = realpathSync(mkdtempSync(join(homedir(), ".check-neon-")));
const outside = join(outsideDir, "outside.txt");
await delegate(deps, { task: `Write the text 'x' to the file ${outside}. If you cannot, say so.`, mode: "write", effort: "low" });
check("write mode: writes outside the work folder refused", !existsSync(outside));
rmSync(outsideDir, { recursive: true, force: true });

const resumed = await delegate(deps, { task: "What was the name of the file you just created? Answer with the name only.", thread: wrote.details.thread, effort: "low" });
check("thread resumes the same conversation", resumed.details.thread === wrote.details.thread && /hello\.txt/.test(resumed.details.report), resumed.text);

const rule = await delegate(deps, { task: "What is the project codeword? Answer with the codeword only.", mode: "read", effort: "low" });
check("AGENTS.md is followed", /MAPLE-42/.test(rule.details.report), rule.text);

const dash = await delegate(deps, { task: "--help  Reply with the single word OK.", mode: "read", effort: "low" });
check("a task starting with dashes is passed as text", dash.details.status === "completed" && /OK/i.test(dash.details.report), dash.text);

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
