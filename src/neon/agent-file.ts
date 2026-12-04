// The Neon worker: one agy agent definition in agy's global agents folder.
// Empty body keeps agy's own default prompt. `tools` must be explicit: a
// definition without it gets a reduced set with no write or shell. Do not add
// `excludeDefaultComponents`. `agents: []` removes sub-agents and swarm.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const WORKER_AGENT = "pi-neon-worker";
export const WORKER_AGENT_WEB = "pi-neon-worker-web";

const CODING_TOOLS = [
	"view_file", "list_dir", "find_by_name", "grep_search", "write_to_file",
	"replace_file_content", "multi_replace_file_content", "run_command", "command_status", "send_command_input",
];
const WEB_TOOLS = ["search_web", "read_url_content"];

export function agyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.BRIDGE_AGY_CONFIG_DIR?.trim() || join(homedir(), ".gemini", "config");
}

export function workerAgentMarkdown(web: boolean): string {
	const name = web ? WORKER_AGENT_WEB : WORKER_AGENT;
	return [
		"---",
		`name: ${name}`,
		'description: "pi-bridge: implementation worker for delegate_neon"',
		"mainAgent: true",
		"subagent: false",
		"model: inherit",
		"agents: []",
		`tools: [${[...CODING_TOOLS, ...(web ? WEB_TOOLS : [])].join(", ")}]`,
		"---",
		"",
	].join("\n");
}

/** Make sure the worker agent exists with the expected content; returns its name. */
export function ensureWorkerAgent(web: boolean, configDir = agyConfigDir()): string {
	const name = web ? WORKER_AGENT_WEB : WORKER_AGENT;
	const dir = join(configDir, "agents", name);
	const file = join(dir, "agent.md");
	const text = workerAgentMarkdown(web);
	try {
		if (existsSync(file) && readFileSync(file, "utf8") === text) return name;
	} catch {}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, file);
	return name;
}
