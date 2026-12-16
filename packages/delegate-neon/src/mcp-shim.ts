#!/usr/bin/env node
// Standalone stdio MCP server shim registered in agy's mcp_config.json.
// Inert (exposes 0 tools) unless delegate-neon supplies a Unix socket and
// per-run token via environment variables.
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const SOCKET_ENV = "PI_NEON_SOCKET";
const TOKEN_ENV = "PI_NEON_TOKEN";
const SERVER_NAME = "pi-neon";
const SERVER_VERSION = "0.1.0";

function send(msg: unknown): void {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(id: unknown, result: unknown): void {
	send({ jsonrpc: "2.0", id, result });
}

function replyError(id: unknown, code: number, message: string): void {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

function activeBridge(): { socketPath: string; token: string } | undefined {
	const socketPath = process.env[SOCKET_ENV]?.trim();
	const token = process.env[TOKEN_ENV]?.trim();
	return socketPath && token ? { socketPath, token } : undefined;
}

function requestBridge(socketPath: string, payload: Record<string, unknown>): Promise<any> {
	return new Promise((resolve, reject) => {
		const sock = createConnection(socketPath);
		sock.setEncoding("utf8");
		let buf = "";
		let settled = false;
		const done = (fn: () => void) => {
			if (settled) return;
			settled = true;
			sock.destroy();
			fn();
		};
		sock.on("connect", () => {
			sock.write(`${JSON.stringify(payload)}\n`);
		});
		sock.on("data", (chunk: string) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			const line = buf.slice(0, nl);
			try {
				done(() => resolve(JSON.parse(line)));
			} catch (err) {
				done(() => reject(err));
			}
		});
		sock.on("error", (err) => done(() => reject(err)));
		sock.on("end", () => {
			if (!settled) done(() => reject(new Error("pi-neon bridge closed the connection")));
		});
	});
}

async function handle(msg: any): Promise<void> {
	const { id, method, params } = msg;
	if (id === undefined) return; // notification

	if (method === "initialize") {
		return reply(id, {
			protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
			capabilities: { tools: {} },
			serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
		});
	}
	if (method === "ping") return reply(id, {});

	const bridge = activeBridge();
	if (method === "tools/list") {
		if (!bridge) return reply(id, { tools: [] });
		try {
			const res = await requestBridge(bridge.socketPath, { token: bridge.token, type: "list" });
			if (res?.error) return reply(id, { tools: [] });
			return reply(id, { tools: Array.isArray(res?.tools) ? res.tools : [] });
		} catch {
			return reply(id, { tools: [] });
		}
	}

	if (method === "tools/call") {
		if (!bridge) {
			return reply(id, {
				isError: true,
				content: [{ type: "text", text: "pi-neon bridge is not active in this session." }],
			});
		}
		try {
			const res = await requestBridge(bridge.socketPath, {
				token: bridge.token,
				type: "call",
				name: typeof params?.name === "string" ? params.name : "",
				args: params?.arguments ?? {},
			});
			if (res?.error) {
				return reply(id, { isError: true, content: [{ type: "text", text: String(res.error) }] });
			}
			return reply(id, res?.result ?? { isError: true, content: [{ type: "text", text: "Empty tool result" }] });
		} catch (err) {
			return reply(id, {
				isError: true,
				content: [{ type: "text", text: `pi-neon bridge error: ${err instanceof Error ? err.message : String(err)}` }],
			});
		}
	}

	return replyError(id, -32601, `Method not found: ${String(method)}`);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	if (!line.trim()) return;
	let msg: unknown;
	try {
		msg = JSON.parse(line);
	} catch {
		return;
	}
	void handle(msg);
});
