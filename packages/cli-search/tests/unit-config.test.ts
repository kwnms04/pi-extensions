import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	applyEnv,
	DEFAULT_AGY_MODEL,
	DEFAULT_CLAUDE_MODEL,
	DEFAULT_TIMEOUT_SEC,
	defaultConfig,
	loadConfig,
	mergeConfig,
} from "../src/config.ts";

test("defaults, overrides, null/empty model clearing, and ignored bad values", () => {
	const d = defaultConfig();
	assert.deepEqual(d, {
		enabled: true,
		claudeModel: DEFAULT_CLAUDE_MODEL,
		agyModel: DEFAULT_AGY_MODEL,
		timeoutSec: DEFAULT_TIMEOUT_SEC,
		debug: false,
	});

	const c = mergeConfig(d, {
		enabled: "no",
		claudeExecutable: " /usr/local/bin/claude ",
		agyExecutable: " /usr/local/bin/agy ",
		claudeModel: " sonnet ",
		agyModel: " gemini-4-carbon-low ",
		timeoutSec: 45,
		debug: true,
		bogus: 123,
	});
	assert.equal(c.enabled, true);
	assert.equal(c.claudeExecutable, "/usr/local/bin/claude");
	assert.equal(c.agyExecutable, "/usr/local/bin/agy");
	assert.equal(c.claudeModel, "sonnet");
	assert.equal(c.agyModel, "gemini-4-carbon-low");
	assert.equal(c.timeoutSec, 45);
	assert.equal(c.debug, true);

	const cleared = mergeConfig(c, { claudeModel: null, agyModel: "", timeoutSec: -5 });
	assert.equal(cleared.claudeModel, undefined);
	assert.equal(cleared.agyModel, undefined);
	assert.equal(cleared.timeoutSec, 45);
});

test("env overrides file values", () => {
	const c = applyEnv(defaultConfig(), {
		CLI_SEARCH_ENABLED: "false",
		CLI_SEARCH_CLAUDE_EXECUTABLE: "/opt/claude",
		CLI_SEARCH_AGY_EXECUTABLE: "/opt/agy",
		CLI_SEARCH_CLAUDE_MODEL: "sonnet",
		CLI_SEARCH_AGY_MODEL: "",
		CLI_SEARCH_TIMEOUT_SEC: "90",
		CLI_SEARCH_DEBUG: "1",
	});
	assert.equal(c.enabled, false);
	assert.equal(c.claudeExecutable, "/opt/claude");
	assert.equal(c.agyExecutable, "/opt/agy");
	assert.equal(c.claudeModel, "sonnet");
	assert.equal(c.agyModel, undefined);
	assert.equal(c.timeoutSec, 90);
	assert.equal(c.debug, true);
});

test("project config applies only when trusted; invalid JSON is reported", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "cli-search-agent-"));
	const cwd = mkdtempSync(join(tmpdir(), "cli-search-proj-"));
	try {
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(agentDir, "cli-search.json"), JSON.stringify({ timeoutSec: 30, claudeModel: "haiku" }));
		writeFileSync(join(cwd, ".pi", "cli-search.json"), JSON.stringify({ timeoutSec: 15, claudeModel: "sonnet" }));
		const env = { PI_CODING_AGENT_DIR: agentDir };

		const untrusted = loadConfig({ cwd, projectTrusted: false, env });
		assert.equal(untrusted.config.timeoutSec, 30);
		assert.equal(untrusted.config.claudeModel, "haiku");

		const trusted = loadConfig({ cwd, projectTrusted: true, env });
		assert.equal(trusted.config.timeoutSec, 15);
		assert.equal(trusted.config.claudeModel, "sonnet");

		writeFileSync(join(agentDir, "cli-search.json"), "{ invalid");
		const bad = loadConfig({ env });
		assert.equal(bad.config.timeoutSec, DEFAULT_TIMEOUT_SEC);
		assert.match(bad.sources[0]?.error ?? "", /JSON/);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});
