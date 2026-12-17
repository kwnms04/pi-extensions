import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listAgyMcpServers } from "../src/cli.ts";
import { defaultConfig } from "../src/config.ts";
import {
	agyPermissions,
	buildAgyArgs,
	buildAgyEnv,
	buildClaudeArgs,
	buildClaudeEnv,
	buildSearchPrompt,
	CLAUDE_STRIP_ENV_VARS,
	classifyError,
	extractUrls,
	formatSearchOutput,
	parseAgyOutput,
	parseClaudeOutput,
	parseSearchText,
	type RunSearchDeps,
	runCliSearch,
	truncateText,
} from "../src/search.ts";

test("buildClaudeArgs enforces WebSearch-only isolation and protects leading dashes", () => {
	const args = buildClaudeArgs({ query: "--version Node.js 22 EOL", model: "haiku" });
	assert.equal(args[0], "-p");
	assert.equal(args[args.indexOf("--model") + 1], "haiku");
	assert.ok(args.includes("--safe-mode"));
	assert.equal(args[args.indexOf("--tools") + 1], "WebSearch");
	assert.equal(args[args.indexOf("--allowedTools") + 1], "WebSearch");
	assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
	assert.equal(args[args.indexOf("--permission-prompts") + 1], "none");
	assert.ok(args.includes("--strict-mcp-config"));
	assert.equal(args[args.indexOf("--setting-sources") + 1], "");
	assert.ok(args.includes("--disable-slash-commands"));
	assert.ok(args.includes("--no-session-persistence"));
	assert.ok(args.includes("--no-chrome"));
	assert.equal(args[args.indexOf("--output-format") + 1], "json");
	assert.equal(args[args.length - 2], "--");
	assert.equal(args[args.length - 1], buildSearchPrompt("--version Node.js 22 EOL"));

	const noModel = buildClaudeArgs({ query: "test" });
	assert.ok(!noModel.includes("--model"));
});

test("buildClaudeEnv strips nested Claude/bridge vars and disables extra MCP traffic", () => {
	const base: NodeJS.ProcessEnv = {
		PATH: "/usr/bin",
		HOME: "/tmp/home",
		CLAUDE_CONFIG_DIR: "/custom/claude",
		CLAUDECODE: "1",
		CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
		CLAUDE_AGENT_SDK_VERSION: "0.3.335",
		CLAUDE_CODE_SSE_PORT: "12345",
		CLAUDE_CODE_SESSION_ID: "abc",
	};
	const env = buildClaudeEnv("/tmp/neutral", base);
	for (const key of CLAUDE_STRIP_ENV_VARS) {
		assert.equal(env[key], undefined, `expected ${key} to be stripped`);
	}
	assert.equal(env.PWD, "/tmp/neutral");
	assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, "0");
	assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
	assert.equal(env.DISABLE_AUTO_COMPACT, "1");
	assert.equal(env.CLAUDE_CONFIG_DIR, "/custom/claude");
});

test("buildAgyArgs denies file/command/url/browser/MCP tools and never skips permissions", () => {
	const args = buildAgyArgs({
		query: "Node.js 22 EOL",
		model: "gemini-4-hydrogen-low",
		mcpServers: ["pi-neon", "other-mcp", "pi-neon"],
	});
	assert.ok(args[0].startsWith("--print="));
	assert.ok(!args.includes("--dangerously-skip-permissions"));
	assert.equal(args[args.indexOf("--output-format") + 1], "json");
	assert.ok(args.includes("--disable-slash-commands"));
	assert.equal(args[args.indexOf("--model") + 1], "gemini-4-hydrogen-low");

	const settingsRaw = args[args.indexOf("--settings") + 1];
	assert.deepEqual(JSON.parse(settingsRaw), agyPermissions(["pi-neon", "other-mcp"]));
	const settings = JSON.parse(settingsRaw);
	assert.deepEqual(settings.permissions.allow, ["search_web(*)"]);
	for (const rule of ["read(*)", "write_file(*)", "command(*)", "read_url(*)", "browser(*)", "mcp(*)", "mcp(pi-neon/*)", "mcp(other-mcp/*)"]) {
		assert.ok(settings.permissions.deny.includes(rule), `expected deny rule ${rule}`);
	}

	const noModel = buildAgyArgs({ query: "test" });
	assert.ok(!noModel.includes("--model"));
});

test("buildAgyEnv strips PI_NEON_* vars and disables auto-update", () => {
	const env = buildAgyEnv("/tmp/neutral", {
		PATH: "/usr/bin",
		PI_NEON_SOCKET: "/tmp/sock",
		PI_NEON_TOKEN: "secret",
	});
	assert.equal(env.PI_NEON_SOCKET, undefined);
	assert.equal(env.PI_NEON_TOKEN, undefined);
	assert.equal(env.PWD, "/tmp/neutral");
	assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
});

test("listAgyMcpServers reads only server names and handles missing/invalid files", () => {
	const dir = mkdtempSync(join(tmpdir(), "cli-search-agycfg-"));
	try {
		assert.deepEqual(listAgyMcpServers(dir), []);
		writeFileSync(
			join(dir, "mcp_config.json"),
			JSON.stringify({ mcpServers: { "pi-neon": { env: { TOKEN: "x" } }, docs: {} } }),
		);
		assert.deepEqual(listAgyMcpServers(dir).sort(), ["docs", "pi-neon"]);
		writeFileSync(join(dir, "mcp_config.json"), "{ broken");
		assert.deepEqual(listAgyMcpServers(dir), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parseClaudeOutput handles success JSON, error JSON, preamble + JSON, and raw text", () => {
	assert.deepEqual(
		parseClaudeOutput(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "April 30, 2027" })),
		{ kind: "ok", text: "April 30, 2027" },
	);
	assert.deepEqual(
		parseClaudeOutput(JSON.stringify({ type: "result", subtype: "error_auth", is_error: true, result: "Not logged in" })),
		{ kind: "error", error: "Not logged in" },
	);
	assert.deepEqual(
		parseClaudeOutput(`Warning: something\n${JSON.stringify({ subtype: "success", is_error: false, result: "ok" })}`),
		{ kind: "ok", text: "ok" },
	);
	assert.deepEqual(parseClaudeOutput("plain raw answer"), { kind: "raw", text: "plain raw answer" });
});

test("parseAgyOutput handles SUCCESS JSON, error JSON, CLI Error line, and raw text", () => {
	assert.deepEqual(
		parseAgyOutput(JSON.stringify({ status: "SUCCESS", response: "Node 22 ends April 30, 2027" })),
		{ kind: "ok", text: "Node 22 ends April 30, 2027" },
	);
	assert.deepEqual(
		parseAgyOutput(JSON.stringify({ status: "ERROR", error: "Please sign in" })),
		{ kind: "error", error: "Please sign in" },
	);
	assert.deepEqual(
		parseAgyOutput("Error: -p took something wrong"),
		{ kind: "error", error: "Error: -p took something wrong" },
	);
	assert.deepEqual(parseAgyOutput("raw response text"), { kind: "raw", text: "raw response text" });
});

test("extractUrls and parseSearchText handle markdown links, balanced parens, dedup, and trailing Sources", () => {
	const raw = [
		"Node.js 22 LTS reaches EOL on April 30, 2027 (see https://nodejs.org/en/about/previous-releases).",
		"More on [Node.js (runtime)](https://en.wikipedia.org/wiki/Node.js_(runtime)).",
		"",
		"### Sources",
		"- [Node.js Releases](https://nodejs.org/en/about/previous-releases)",
		"- https://github.com/nodejs/Release,",
	].join("\n");

	assert.deepEqual(extractUrls(raw), [
		"https://nodejs.org/en/about/previous-releases",
		"https://en.wikipedia.org/wiki/Node.js_(runtime)",
		"https://github.com/nodejs/Release",
	]);

	const parsed = parseSearchText(raw);
	assert.equal(parsed.parsed, true);
	assert.ok(!parsed.answer.includes("### Sources"));
	assert.ok(parsed.answer.includes("April 30, 2027"));
	assert.equal(parsed.sources.length, 3);
});

test("parseSearchText supports structured JSON response and raw text without URLs", () => {
	const structured = parseSearchText(
		'```json\n{"answer":"EOL is April 30, 2027.","sources":["https://nodejs.org/en/about/previous-releases"]}\n```',
	);
	assert.equal(structured.parsed, true);
	assert.equal(structured.answer, "EOL is April 30, 2027.");
	assert.deepEqual(structured.sources, ["https://nodejs.org/en/about/previous-releases"]);

	const plain = parseSearchText("Just a plain answer with no links.");
	assert.equal(plain.parsed, false);
	assert.equal(plain.answer, "Just a plain answer with no links.");
	assert.deepEqual(plain.sources, []);
});

test("truncateText and formatSearchOutput strictly enforce maxChars", () => {
	assert.equal(truncateText("short", 100), "short");
	const cut = truncateText("a".repeat(200), 50);
	assert.ok(cut.length <= 50);
	assert.ok(cut.endsWith("\n[truncated]"));

	const parsed = {
		answer: "Answer ".repeat(200),
		sources: Array.from({ length: 25 }, (_, i) => `https://example.com/page-${i}`),
		parsed: true,
	};
	const formatted = formatSearchOutput(parsed, "", 400);
	assert.ok(formatted.length <= 400, `length ${formatted.length} exceeded 400`);
	assert.ok(formatted.includes("Sources:"));
	assert.ok(formatted.includes("https://example.com/page-0"));

	const noSources = formatSearchOutput({ answer: "raw ".repeat(50), sources: [], parsed: false }, "fallback", 60);
	assert.ok(noSources.length <= 60);
	assert.ok(!noSources.includes("Sources:"));
});

test("classifyError detects auth errors for claude and agy", () => {
	assert.match(classifyError("claude", "Error: You are not logged in"), /claude auth login/);
	assert.match(classifyError("agy", "Please sign in with agy login"), /agy login/);
	assert.equal(classifyError("claude", "network timeout"), "network timeout");
});

function writeFakeCli(dir: string, name: string, jsBody: string): string {
	const file = join(dir, name);
	writeFileSync(file, `#!/usr/bin/env node\n${jsBody}\n`, { mode: 0o755 });
	chmodSync(file, 0o755);
	return file;
}

test("runCliSearch handles missing CLI, disabled config, empty query, and pre-aborted signal", async () => {
	const baseDeps: RunSearchDeps = {
		config: () => defaultConfig(),
		executable: () => undefined,
	};

	const empty = await runCliSearch(baseDeps, "claude", { query: "   " });
	assert.equal(empty.isError, true);
	assert.match(empty.text, /empty/);

	const ac = new AbortController();
	ac.abort();
	const aborted = await runCliSearch(baseDeps, "claude", { query: "test" }, ac.signal);
	assert.equal(aborted.isError, true);
	assert.equal(aborted.details.status, "aborted");

	const disabled = await runCliSearch(
		{ ...baseDeps, config: () => ({ ...defaultConfig(), enabled: false }) },
		"agy",
		{ query: "test" },
	);
	assert.equal(disabled.isError, true);
	assert.match(disabled.text, /disabled/);

	const missing = await runCliSearch(baseDeps, "claude", { query: "test" });
	assert.equal(missing.isError, true);
	assert.match(missing.text, /not found/);
});

test("runCliSearch runs fake claude & agy CLIs in neutral empty cwd and cleans up", async () => {
	const binDir = mkdtempSync(join(tmpdir(), "cli-search-bin-"));
	try {
		const fakeClaude = writeFakeCli(
			binDir,
			"fake-claude",
			`
const fs = require("node:fs");
const entries = fs.readdirSync(process.cwd());
if (entries.length !== 0) {
  process.stderr.write("cwd not empty: " + entries.join(","));
  process.exit(2);
}
if (process.env.CLAUDECODE || process.env.CLAUDE_AGENT_SDK_VERSION) {
  process.stderr.write("leaked claude env");
  process.exit(3);
}
const out = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Node 22 EOL is April 30, 2027.\\n\\nSources:\\n- https://nodejs.org/en/about/previous-releases"
};
process.stdout.write(JSON.stringify(out));
`,
		);

		const fakeAgy = writeFakeCli(
			binDir,
			"fake-agy",
			`
if (process.env.PI_NEON_SOCKET) {
  process.stderr.write("leaked PI_NEON env");
  process.exit(4);
}
const out = {
  status: "SUCCESS",
  response: "Node.js 22 ends April 30, 2027.\\n\\nSources:\\n- https://endoflife.date/nodejs"
};
process.stdout.write(JSON.stringify(out));
`,
		);

		const deps: RunSearchDeps = {
			config: () => defaultConfig(),
			executable: (p) => (p === "claude" ? fakeClaude : fakeAgy),
			env: {
				PATH: process.env.PATH,
				CLAUDECODE: "1",
				CLAUDE_AGENT_SDK_VERSION: "0.3.335",
				PI_NEON_SOCKET: "/tmp/should-be-stripped",
			},
		};

		const cRes = await runCliSearch(deps, "claude", { query: "Node 22 EOL" });
		assert.equal(cRes.isError, false, cRes.text);
		assert.equal(cRes.details.status, "ok");
		assert.ok(cRes.text.includes("April 30, 2027"));
		assert.deepEqual(cRes.details.sources, ["https://nodejs.org/en/about/previous-releases"]);

		const aRes = await runCliSearch(deps, "agy", { query: "Node 22 EOL" });
		assert.equal(aRes.isError, false, aRes.text);
		assert.equal(aRes.details.status, "ok");
		assert.deepEqual(aRes.details.sources, ["https://endoflife.date/nodejs"]);
	} finally {
		rmSync(binDir, { recursive: true, force: true });
	}
});

test("runCliSearch handles non-zero exit, auth error, timeout kill, and abort kill", async () => {
	const binDir = mkdtempSync(join(tmpdir(), "cli-search-err-"));
	const markerCwd = mkdtempSync(join(tmpdir(), "cli-search-cwd-"));
	try {
		const authFail = writeFakeCli(binDir, "auth-fail", `process.stderr.write("Not logged in. Run claude auth login"); process.exit(1);`);
		const sleeper = writeFakeCli(binDir, "sleeper", `setTimeout(() => {}, 30000);`);

		const authRes = await runCliSearch(
			{ config: () => defaultConfig(), executable: () => authFail, neutralCwd: markerCwd },
			"claude",
			{ query: "test" },
		);
		assert.equal(authRes.isError, true);
		assert.match(authRes.text, /claude auth login/);
		// Injected neutralCwd must not be deleted; only auto-created temp dirs are removed.
		assert.equal(existsSync(markerCwd), true);
		assert.deepEqual(readdirSync(markerCwd), []);

		const timeoutRes = await runCliSearch(
			{ config: () => defaultConfig(), executable: () => sleeper, killGraceMs: 200 },
			"agy",
			{ query: "slow", timeoutSec: 0.15 },
		);
		assert.equal(timeoutRes.isError, true);
		assert.equal(timeoutRes.details.status, "timeout");
		assert.match(timeoutRes.text, /timed out/);

		const ac = new AbortController();
		setTimeout(() => ac.abort(), 100);
		const abortRes = await runCliSearch(
			{ config: () => defaultConfig(), executable: () => sleeper, killGraceMs: 200 },
			"claude",
			{ query: "abort me", timeoutSec: 10 },
			ac.signal,
		);
		assert.equal(abortRes.isError, true);
		assert.equal(abortRes.details.status, "aborted");
	} finally {
		rmSync(binDir, { recursive: true, force: true });
		rmSync(markerCwd, { recursive: true, force: true });
	}
});
