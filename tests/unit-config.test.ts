import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyEnv, defaultConfig, loadConfig, mergeConfig, resolveEffort } from "../src/config.ts";

test("mergeConfig ignores unknown keys and wrong types", () => {
	const c = mergeConfig(defaultConfig(), { claude: { enabled: "no", fastMode: true }, agy: { executable: " /x/agy " }, forceEffort: "huge", bogus: 1 });
	assert.equal(c.claude.enabled, true);
	assert.equal(c.claude.fastMode, true);
	assert.equal(c.agy.executable, "/x/agy");
	assert.equal(c.forceEffort, undefined);
});

test("forceEffort none clears an earlier value", () => {
	const a = mergeConfig(defaultConfig(), { forceEffort: "high" });
	assert.equal(a.forceEffort, "high");
	assert.equal(mergeConfig(a, { forceEffort: "none" }).forceEffort, undefined);
});

test("env overrides file values", () => {
	const c = applyEnv(mergeConfig(defaultConfig(), { agy: { enabled: true } }), { BRIDGE_AGY_ENABLED: "0", BRIDGE_DEBUG: "1", BRIDGE_FORCE_EFFORT: "low" });
	assert.equal(c.agy.enabled, false);
	assert.equal(c.debug, true);
	assert.equal(c.forceEffort, "low");
});

test("project file applies only when trusted; invalid JSON is reported", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "bridge-agent-"));
	const cwd = mkdtempSync(join(tmpdir(), "bridge-proj-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(agentDir, "bridge.json"), JSON.stringify({ claude: { fastMode: true } }));
	writeFileSync(join(cwd, ".pi", "bridge.json"), JSON.stringify({ claude: { fastMode: false } }));
	const env = { PI_CODING_AGENT_DIR: agentDir };
	assert.equal(loadConfig({ cwd, projectTrusted: false, env }).config.claude.fastMode, true);
	assert.equal(loadConfig({ cwd, projectTrusted: true, env }).config.claude.fastMode, false);

	writeFileSync(join(agentDir, "bridge.json"), "{ nope");
	const { config, sources } = loadConfig({ env });
	assert.equal(config.claude.fastMode, false);
	assert.match(sources[0].error ?? "", /JSON/);
});

test("resolveEffort precedence: model > bridge/model > * > force > pi", () => {
	const c = { ...defaultConfig(), forceEffort: "low" as const, modelEffortOverrides: { "*": "medium" as const, "bridge/gemini-4-neon": "xhigh" as const, "claude-opus-5-5": "max" as const } };
	assert.equal(resolveEffort(c, "claude-opus-5-5", "high"), "max");
	assert.equal(resolveEffort(c, "gemini-4-neon", "high"), "xhigh");
	assert.equal(resolveEffort(c, "gemini-4-carbon", "high"), "medium");
	assert.equal(resolveEffort({ ...c, modelEffortOverrides: {} }, "x", "high"), "low");
	assert.equal(resolveEffort(defaultConfig(), "x", "high"), "high");
});

test("neon section: defaults, overrides, and ignored bad values", () => {
	const d = defaultConfig().neon;
	assert.deepEqual(d, { enabled: true, model: "gemini-4-neon", effort: "high", web: false });
	const c = mergeConfig(defaultConfig(), { neon: { model: " gemini-4-carbon ", effort: "max2", timeoutMin: 30, web: true } });
	assert.equal(c.neon.model, "gemini-4-carbon");
	assert.equal(c.neon.effort, "high");
	assert.equal(c.neon.timeoutMin, 30);
	assert.equal(c.neon.web, true);
	assert.equal(mergeConfig(c, { neon: { timeoutMin: null } }).neon.timeoutMin, undefined);
	assert.equal(applyEnv(c, { BRIDGE_NEON_ENABLED: "0" }).neon.enabled, false);
});
