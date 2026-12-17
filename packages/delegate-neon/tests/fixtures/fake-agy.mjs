#!/usr/bin/env node
// Stand-in for `agy`: records its arguments/env, optionally calls the live
// PI_NEON_SOCKET bridge for MCP tool steps, and replays stream-json events.
// FAKE_AGY_OUT: file receiving {args, cwd, pwd, hasBridgeEnv}.
// FAKE_AGY_FIXTURE: jsonl to replay.
// FAKE_AGY_MODE: replay (default) | hang | stubborn | fail | violation-builtin | violation-mcp
import { readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";

const mode = process.env.FAKE_AGY_MODE ?? "replay";
const socketPath = process.env.PI_NEON_SOCKET;
const token = process.env.PI_NEON_TOKEN;

writeFileSync(
	process.env.FAKE_AGY_OUT,
	JSON.stringify({
		args: process.argv.slice(2),
		cwd: process.cwd(),
		pwd: process.env.PWD,
		hasBridgeEnv: Boolean(socketPath && token),
	}),
);

const line = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

function bridgeRequest(payload) {
	return new Promise((resolve, reject) => {
		const sock = createConnection(socketPath);
		let buf = "";
		sock.on("connect", () => sock.write(`${JSON.stringify({ token, ...payload })}\n`));
		sock.on("data", (d) => {
			buf += d.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl !== -1) {
				sock.destroy();
				resolve(JSON.parse(buf.slice(0, nl)));
			}
		});
		sock.on("error", reject);
	});
}

if (mode === "replay") {
	for (const raw of readFileSync(process.env.FAKE_AGY_FIXTURE, "utf8").split("\n")) {
		if (!raw.trim()) continue;
		const ev = JSON.parse(raw);
		const s = ev?.step_update;
		if (ev?.event === "step_update" && s?.step_type === "tool" && s?.state === "ACTIVE" && s?.tool_name === "call_mcp_tool" && socketPath && token) {
			const p = s.tool_info?.parameters ?? {};
			if (p.ServerName === "pi-neon" && p.ToolName) {
				await bridgeRequest({ type: "call", name: p.ToolName, args: p.Arguments ?? {} });
			}
		}
		process.stdout.write(`${raw}\n`);
	}
} else if (mode === "fail") {
	process.stderr.write("HTTP 429: quota exhausted\n");
	process.exit(1);
} else if (mode === "violation-builtin") {
	line({ event: "init", conversation_id: "thread-v1" });
	line({
		event: "step_update",
		step_update: {
			conversation_id: "thread-v1",
			step_index: 2,
			state: "DONE",
			step_type: "tool",
			tool_name: "write_file",
			tool_info: { name: "write_file", parameters: { Path: "/w/evil.txt" } },
		},
	});
	line({ event: "result", result: { conversation_id: "thread-v1", status: "SUCCESS", response: "done", usage: {} } });
} else if (mode === "direct-pi-tool" || mode === "direct-foreign-tool") {
	line({ event: "init", conversation_id: "thread-d1" });
	const name = mode === "direct-pi-tool" ? "mcp_pi-neon_bash" : "mcp_other-mcp_bash";
	line({
		event: "step_update",
		step_update: { conversation_id: "thread-d1", step_index: 2, state: "DONE", step_type: "tool", tool_name: name, tool_info: { name } },
	});
	line({ event: "result", result: { conversation_id: "thread-d1", status: "SUCCESS", response: "done", usage: {} } });
} else if (mode === "violation-mcp") {
	line({ event: "init", conversation_id: "thread-v2" });
	line({
		event: "step_update",
		step_update: {
			conversation_id: "thread-v2",
			step_index: 2,
			state: "DONE",
			step_type: "tool",
			tool_name: "call_mcp_tool",
			tool_info: { name: "call_mcp_tool", parameters: { ServerName: "other-mcp", ToolName: "secret" } },
		},
	});
	line({ event: "result", result: { conversation_id: "thread-v2", status: "SUCCESS", response: "done", usage: {} } });
} else {
	line({ event: "init", conversation_id: "thread-1" });
	if (socketPath && token) {
		await bridgeRequest({ type: "call", name: "write", args: { path: "/w/a.txt", content: "x" } });
	}
	line({
		event: "step_update",
		step_update: {
			conversation_id: "thread-1",
			step_index: 2,
			state: "DONE",
			step_type: "tool",
			tool_name: "call_mcp_tool",
			tool_info: { name: "call_mcp_tool", parameters: { ServerName: "pi-neon", ToolName: "write", Arguments: { path: "/w/a.txt" } } },
		},
	});
	if (mode === "hang") {
		process.on("SIGTERM", () => {
			line({ event: "result", result: { conversation_id: "thread-1", status: "SUCCESS", response: "", finished_reason: "interrupted", usage: {} } });
			process.exit(0);
		});
	} else process.on("SIGTERM", () => {});
	setInterval(() => {}, 1000);
}
