#!/usr/bin/env node
// Stand-in for `agy`: records its arguments and replays a recorded stream-json run.
// FAKE_AGY_OUT: file receiving {args, cwd}. FAKE_AGY_FIXTURE: jsonl to replay.
// FAKE_AGY_MODE: replay (default) | hang (SIGTERM => interrupted result) | stubborn (ignores SIGTERM) | fail (stderr, exit 1)
import { readFileSync, writeFileSync } from "node:fs";
const mode = process.env.FAKE_AGY_MODE ?? "replay";
writeFileSync(process.env.FAKE_AGY_OUT, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD }));
const line = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const tool = (state, name, parameters, extra = {}) =>
	line({ event: "step_update", step_update: { conversation_id: "thread-1", step_index: 2, state, step_type: "tool", tool_name: name, tool_info: { name, parameters, ...extra } } });
if (mode === "replay") {
	for (const l of readFileSync(process.env.FAKE_AGY_FIXTURE, "utf8").split("\n")) if (l.trim()) process.stdout.write(`${l}\n`);
} else if (mode === "fail") {
	process.stderr.write("HTTP 429: quota exhausted\n");
	process.exit(1);
} else {
	line({ event: "init", conversation_id: "thread-1" });
	tool("ACTIVE", "write_file", { Path: "/w/a.txt" });
	tool("DONE", "write_file", { Path: "/w/a.txt" });
	tool("ACTIVE", "run_command", { CommandLine: "sleep 100" });
	if (mode === "hang") {
		process.on("SIGTERM", () => {
			line({ event: "result", result: { conversation_id: "thread-1", status: "SUCCESS", response: "", finished_reason: "interrupted", usage: {} } });
			process.exit(0);
		});
	} else process.on("SIGTERM", () => {});
	setInterval(() => {}, 1000);
}
