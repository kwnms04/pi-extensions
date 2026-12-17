// background: small Pi extension for running long shell commands in the background.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalBashOperations, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createJobManager, DEFAULT_TAIL_LINES } from "./jobs.ts";

const GUIDELINES = [
	"Use bg_run for commands that may take longer than ~30s (builds, full test suites, installs, servers, watchers); keep bash for quick commands whose output is needed now.",
	"After bg_run, continue with independent work or end your turn; an automatic message arrives on exit with the exit code and log tail — never sleep, poll, or tail the log to wait.",
	"Use bg_status to inspect a job's state/log and bg_kill to stop one.",
	"Do not redirect bg_run output to a file (>, 2>&1, nohup): output is already saved to the job's log.",
];

const reply = (text: string, isError = false, details: Record<string, unknown> = {}) =>
	isError ? { content: [{ type: "text" as const, text }], details, isError: true } : { content: [{ type: "text" as const, text }], details };

export default function registerBackground(pi: ExtensionAPI) {
	let latestCtx: ExtensionContext | undefined;

	const refreshWidget = () => {
		if (!latestCtx?.hasUI) return;
		const running = manager.running();
		// shortcut: static start timestamp instead of a ticking timer, so elapsed time isn't live
		const lines = running.map((j) => `▸ ${j.id} ${j.label} · started ${new Date(j.started).toTimeString().slice(0, 8)}`);
		latestCtx.ui.setWidget("background-jobs", lines.length ? lines : undefined);
	};

	const manager = createJobManager({
		logDir: join(tmpdir(), "pi-bg"),
		exec: (command, cwd, options) => {
			const { shellPath, shellCommandPrefix } = pi.getSettings();
			return createLocalBashOperations({ shellPath }).exec(shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command, cwd, options);
		},
		notify: ({ id, exitCode, log, content }) => {
			// Steer delivers before the next step; followUp waits until the whole run ends, which can be hours late on long runs.
			pi.sendMessage({ customType: "background-job", content, display: true, details: { id, exitCode, log } }, { triggerTurn: true, deliverAs: "steer" });
		},
		onChange: refreshWidget,
	});

	pi.registerTool({
		name: "bg_run",
		label: "Background run",
		description: "Start a shell command in the background and return immediately with a job id. Output goes to a log file and an automatic message arrives on exit.",
		promptSnippet: "Run long shell commands (builds, installs, full test suites, servers) in the background",
		promptGuidelines: GUIDELINES,
		executionMode: "sequential",
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to run." }),
			name: Type.Optional(Type.String({ description: "Short label shown in place of the command." })),
			cwd: Type.Optional(Type.String({ description: "Working directory (defaults to session cwd)." })),
		}),
		async execute(_id, params, _sig, _upd, ctx) {
			latestCtx = ctx;
			try {
				const job = manager.start({ command: params.command, cwd: params.cwd ?? ctx.cwd, name: params.name });
				return reply(`Started ${job.id}; log: ${job.log}. You will be notified when it exits; do not poll or sleep.`, false, { id: job.id, log: job.log });
			} catch (err) {
				return reply(err instanceof Error ? err.message : String(err), true);
			}
		},
	});

	pi.registerTool({
		name: "bg_status",
		label: "Background status",
		description: "List background jobs, or show one job's status and log tail.",
		promptSnippet: "Inspect background jobs and read their log tail",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Job id such as bg1; omit to list all jobs." })),
			lines: Type.Optional(Type.Number({ description: `Log lines to show (default ${DEFAULT_TAIL_LINES}).` })),
		}),
		async execute(_id, params, _sig, _upd, ctx) {
			latestCtx = ctx;
			const res = manager.status(params.id, params.lines);
			return res.ok ? reply(res.text) : reply(res.error, true);
		},
	});

	pi.registerTool({
		name: "bg_kill",
		label: "Background kill",
		description: "Stop a running background job.",
		promptSnippet: "Stop a running background job",
		parameters: Type.Object({ id: Type.String({ description: "Job id such as bg1." }) }),
		async execute(_id, params, _sig, _upd, ctx) {
			latestCtx = ctx;
			const res = manager.stop(params.id);
			return res.ok ? reply(res.text) : reply(res.error, true);
		},
	});

	pi.registerCommand("bg", {
		description: "List background jobs or stop one (/bg kill <id>)",
		getArgumentCompletions: (prefix) => {
			const lower = prefix.trimStart().toLowerCase();
			const running = manager.running();
			if (lower.startsWith("kill ")) {
				const items = running.filter((j) => j.id.startsWith(lower.slice(5).trim())).map((j) => ({ value: `kill ${j.id}`, label: `kill ${j.id}`, description: j.label }));
				return items.length ? items : null;
			}
			return "kill".startsWith(lower.trim()) && running.length > 0 ? [{ value: "kill ", label: "kill <id>", description: "Stop a running background job" }] : null;
		},
		handler: async (args, ctx) => {
			latestCtx = ctx;
			const trimmed = args.trim();
			const killMatch = /^kill(?:\s+(.*))?$/i.exec(trimmed);
			const res = killMatch ? (killMatch[1]?.trim() ? manager.stop(killMatch[1].trim()) : undefined) : manager.status(trimmed || undefined);
			if (!res) return ctx.ui.notify("Usage: /bg kill <id>", "info");
			ctx.ui.notify(res.ok ? res.text : res.error, res.ok ? "info" : "warning");
		},
	});

	pi.on("session_start", (_ev, ctx) => { latestCtx = ctx; refreshWidget(); });
	pi.on("session_shutdown", () => { manager.stopAll(); });
}
