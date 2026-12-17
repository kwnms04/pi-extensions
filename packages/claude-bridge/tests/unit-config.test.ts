import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyEnv, defaultConfig, loadConfig, mergeConfig, resolveEffort } from "../src/config.ts";

test("mergeConfig ignores unknown keys and wrong types", () => {
	const c = mergeConfig(defaultConfig(), { enabled: "no", fastMode: true, executable: " /x/claude ", forceEffort: "huge", bogus: 1 });
	assert.equal(c.enabled, true);
	assert.equal(c.fastMode, true);
	assert.equal(c.executable, "/x/claude");
	assert.equal(c.forceEffort, undefined);
});

test("forceEffort none clears an earlier value", () => {
	const a = mergeConfig(defaultConfig(), { forceEffort: "high" });
	assert.equal(a.forceEffort, "high");
	assert.equal(mergeConfig(a, { forceEffort: "none" }).forceEffort, undefined);
});

test("env overrides file values", () => {
	const c = applyEnv(mergeConfig(defaultConfig(), { enabled: true }), { BRIDGE_CLAUDE_ENABLED: "0", BRIDGE_DEBUG: "1", BRIDGE_FORCE_EFFORT: "low" });
	assert.equal(c.enabled, false);
	assert.equal(c.debug, true);
	assert.equal(c.forceEffort, "low");
});

test("project file applies only when trusted; invalid JSON is reported", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "bridge-agent-"));
	const cwd = mkdtempSync(join(tmpdir(), "bridge-proj-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ fastMode: true }));
	writeFileSync(join(cwd, ".pi", "claude-bridge.json"), JSON.stringify({ fastMode: false }));
	const env = { PI_CODING_AGENT_DIR: agentDir };
	assert.equal(loadConfig({ cwd, projectTrusted: false, env }).config.fastMode, true);
	assert.equal(loadConfig({ cwd, projectTrusted: true, env }).config.fastMode, false);

	writeFileSync(join(agentDir, "claude-bridge.json"), "{ nope");
	const { config, sources } = loadConfig({ env });
	assert.equal(config.fastMode, false);
	assert.match(sources[0].error ?? "", /JSON/);
});

test("mergeConfig merges env map and ignores non-string values", () => {
	const a = mergeConfig(defaultConfig(), { env: { HTTPS_PROXY: "http://proxy:8080", FOO: "bar", BAD: 123, ARR: ["x"] } });
	assert.deepEqual(a.env, { HTTPS_PROXY: "http://proxy:8080", FOO: "bar" });
	const b = mergeConfig(a, { env: { FOO: "", EXTRA: "1" } });
	assert.deepEqual(b.env, { HTTPS_PROXY: "http://proxy:8080", FOO: "", EXTRA: "1" });
	assert.deepEqual(mergeConfig(a, { env: ["not", "object"] }).env, a.env);
});

test("resolveEffort precedence: model > bridge/model > * > force > pi", () => {
	const c = { ...defaultConfig(), forceEffort: "low" as const, modelEffortOverrides: { "*": "medium" as const, "bridge/claude-sonnet-4-5": "xhigh" as const, "claude-opus-5-5": "max" as const } };
	assert.equal(resolveEffort(c, "claude-opus-5-5", "high"), "max");
	assert.equal(resolveEffort(c, "claude-sonnet-4-5", "high"), "xhigh");
	assert.equal(resolveEffort(c, "claude-haiku-4-5", "high"), "medium");
	assert.equal(resolveEffort({ ...c, modelEffortOverrides: {} }, "x", "high"), "low");
	assert.equal(resolveEffort(defaultConfig(), "x", "high"), "high");
});
