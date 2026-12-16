// Per-delegation Unix socket bridge that exposes Pi tools to agy's pi-neon MCP
// shim and records ground-truth tool observations (files modified, commands).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const SOCKET_ENV = "PI_NEON_SOCKET";
export const TOKEN_ENV = "PI_NEON_TOKEN";

/** Pi's default read-only tools, exposed when delegate_neon runs in `read` mode. */
export const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export interface BridgedTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export type BridgedContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface BridgedToolResult {
	content: BridgedContentBlock[];
	isError?: boolean;
}

export interface ToolHost {
	tools(): BridgedTool[];
	execute(name: string, args: unknown, signal?: AbortSignal): Promise<BridgedToolResult>;
}

/** Convert a Pi tool's TypeBox/JSON schema into a plain JSON Schema object. */
export function toInputSchema(parameters: unknown): Record<string, unknown> {
	try {
		const schema = JSON.parse(JSON.stringify(parameters ?? {}));
		if (schema && typeof schema === "object" && !Array.isArray(schema) && schema.type === "object") {
			return schema as Record<string, unknown>;
		}
	} catch {}
	return { type: "object", properties: {} };
}

/** Filter Pi tools for a delegation run: never recurse, and apply allowlist or mode. */
export function filterToolsForMode(
	tools: readonly BridgedTool[],
	mode: "read" | "write",
	excludeTools: string | readonly string[] = "delegate_neon",
	allowedTools?: readonly string[],
): BridgedTool[] {
	const excluded = new Set(typeof excludeTools === "string" ? [excludeTools] : excludeTools);
	const allowed = allowedTools !== undefined ? new Set(allowedTools) : undefined;
	return tools.filter((t) => {
		if (excluded.has(t.name)) return false;
		if (allowed !== undefined) return allowed.has(t.name);
		return mode === "read" ? READ_ONLY_TOOLS.has(t.name) : true;
	});
}

function tokenMatches(expected: string, actual: unknown): boolean {
	if (typeof actual !== "string") return false;
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(actual, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function stringParam(args: unknown, keys: string[]): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const rec = args as Record<string, unknown>;
	for (const k of keys) {
		if (typeof rec[k] === "string" && rec[k]) return rec[k] as string;
	}
	return undefined;
}

export interface ToolObservation {
	onStart?(name: string, target: string): void;
	onFileModified?(path: string): void;
	onCommand?(command: string, ok: boolean): void;
	onDenied?(action: string): void;
}

export interface ActiveMcpBridge {
	socketPath: string;
	token: string;
	env: Record<string, string>;
	close(): Promise<void>;
}

export async function startMcpBridge(opts: {
	host: ToolHost;
	mode: "read" | "write";
	allowedTools?: readonly string[];
	excludeTools?: readonly string[];
	cwd: string;
	signal?: AbortSignal;
	observe?: ToolObservation;
}): Promise<ActiveMcpBridge> {
	const allowedTools = filterToolsForMode(opts.host.tools(), opts.mode, opts.excludeTools ?? ["delegate_neon"], opts.allowedTools);
	const allowedNames = new Set(allowedTools.map((t) => t.name));
	const token = randomBytes(24).toString("hex");
	const dir = mkdtempSync(join(tmpdir(), "pn-"));
	chmodSync(dir, 0o700);
	const socketPath = join(dir, "s.sock");

	const sockets = new Set<Socket>();
	const server: Server = createServer((sock) => {
		sockets.add(sock);
		sock.on("error", () => {});
		sock.on("close", () => sockets.delete(sock));
		sock.setEncoding("utf8");
		let buf = "";
		let handled = false;
		sock.on("data", (chunk: string) => {
			if (handled) return;
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			handled = true;
			const line = buf.slice(0, nl);
			void handleRequest(line)
				.then((res) => {
					if (!sock.destroyed) sock.end(`${JSON.stringify(res)}\n`);
				})
				.catch((err) => {
					if (!sock.destroyed) sock.end(`${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n`);
				});
		});
	});

	async function handleRequest(line: string): Promise<Record<string, unknown>> {
		let req: any;
		try {
			req = JSON.parse(line);
		} catch {
			return { error: "Invalid JSON request" };
		}
		if (!tokenMatches(token, req?.token)) {
			return { error: "Unauthorized bridge token" };
		}
		if (req.type === "list") {
			return { tools: allowedTools };
		}
		if (req.type === "call") {
			const name = typeof req.name === "string" ? req.name : "";
			const args = req.args ?? {};
			if (!allowedNames.has(name)) {
				opts.observe?.onDenied?.(`pi-neon/${name}`);
				const reason =
					opts.allowedTools !== undefined
						? `Tool "${name}" is not allowed for this agent.`
						: `Tool "${name}" is not available in ${opts.mode} mode.`;
				return {
					result: {
						isError: true,
						content: [{ type: "text", text: reason }],
					},
				};
			}
			const rawPath = stringParam(args, ["path", "file_path"]);
			const command = stringParam(args, ["command"]);
			const target = rawPath ?? command ?? stringParam(args, ["pattern", "query"]) ?? "";
			opts.observe?.onStart?.(name, target);

			let result: BridgedToolResult;
			try {
				result = await opts.host.execute(name, args, opts.signal);
			} catch (err) {
				result = {
					isError: true,
					content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
				};
			}
			const failed = !!result.isError;
			if (WRITE_TOOLS.has(name) && rawPath && !failed) {
				opts.observe?.onFileModified?.(isAbsolute(rawPath) ? rawPath : resolve(opts.cwd, rawPath));
			}
			if (SHELL_TOOLS.has(name) && command) {
				opts.observe?.onCommand?.(command, !failed);
			}
			const content = result.content.length ? result.content : [{ type: "text" as const, text: "" }];
			return { result: { content, ...(failed ? { isError: true } : {}) } };
		}
		return { error: `Unknown bridge request type: ${String(req?.type)}` };
	}

	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(socketPath, () => {
				server.off("error", rejectListen);
				server.on("error", () => {});
				try {
					chmodSync(socketPath, 0o600);
				} catch {}
				resolveListen();
			});
		});
	} catch (err) {
		rmSync(dir, { recursive: true, force: true });
		throw err;
	}

	let closed = false;
	return {
		socketPath,
		token,
		env: { [SOCKET_ENV]: socketPath, [TOKEN_ENV]: token },
		async close() {
			if (closed) return;
			closed = true;
			for (const s of sockets) s.destroy();
			await new Promise<void>((r) => server.close(() => r()));
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
