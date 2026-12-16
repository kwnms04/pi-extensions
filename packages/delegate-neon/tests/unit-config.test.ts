import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyEnv, defaultConfig, loadConfig, mergeConfig } from "../src/config.ts";

test("defaults, overrides, and ignored bad values", () => {
	const d = defaultConfig();
	assert.deepEqual(d, { enabled: true, model: "gemini-4-neon", effort: "high", debug: false });
	const c = mergeConfig(d, { enabled: "no", executable: " /x/agy ", model: " gemini-4-carbon ", effort: "max2", timeoutMin: 30, bogus: 1 });
	assert.equal(c.enabled, true);
	assert.equal(c.executable, "/x/agy");
	assert.equal(c.model, "gemini-4-carbon");
	assert.equal(c.effort, "high");
	assert.equal(c.timeoutMin, 30);
	assert.equal(mergeConfig(c, { timeoutMin: null }).timeoutMin, undefined);
});

test("env overrides file values", () => {
	const c = applyEnv(mergeConfig(defaultConfig(), { enabled: true, debug: false }), {
		NEON_ENABLED: "0",
		NEON_AGY_EXECUTABLE: "/opt/agy",
		NEON_MODEL: "gemini-4-carbon",
		NEON_EFFORT: "low",
		NEON_DEBUG: "1",
	});
	assert.equal(c.enabled, false);
	assert.equal(c.executable, "/opt/agy");
	assert.equal(c.model, "gemini-4-carbon");
	assert.equal(c.effort, "low");
	assert.equal(c.debug, true);
});

test("project file applies only when trusted; invalid JSON is reported", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "neon-agent-"));
	const cwd = mkdtempSync(join(tmpdir(), "neon-proj-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(agentDir, "neon.json"), JSON.stringify({ effort: "low" }));
	writeFileSync(join(cwd, ".pi", "neon.json"), JSON.stringify({ effort: "medium" }));
	const env = { PI_CODING_AGENT_DIR: agentDir };
	assert.equal(loadConfig({ cwd, projectTrusted: false, env }).config.effort, "low");
	assert.equal(loadConfig({ cwd, projectTrusted: true, env }).config.effort, "medium");

	writeFileSync(join(agentDir, "neon.json"), "{ nope");
	const { config, sources } = loadConfig({ env });
	assert.equal(config.effort, "high");
	assert.match(sources[0].error ?? "", /JSON/);
});
