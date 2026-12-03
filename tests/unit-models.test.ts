import assert from "node:assert/strict";
import { test } from "node:test";
import { agyModelName, parseAgyModels } from "../src/agy-models.ts";
import { agyModels, claudeModels, engineFor } from "../src/models.ts";

// Captured from `agy models` (agy 1.5.22, 2026-12-04).
const AGY_MODELS_OUTPUT = `gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
gemini-pro-orchestrator-argon\tOrchestrator (Argon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
`;

test("parseAgyModels groups effort variants and skips single-level entries", () => {
	const models = parseAgyModels(AGY_MODELS_OUTPUT);
	const ids = models.map((m) => m.id);
	assert.deepEqual(ids, ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "claude-opus-5-5"]);
	const carbon = models.find((m) => m.id === "gemini-4-carbon")!;
	assert.deepEqual(Object.keys(carbon.levels).sort(), ["high", "low", "medium"]);
});

test("agyModelName picks the exact or nearest level", () => {
	const carbon = parseAgyModels(AGY_MODELS_OUTPUT).find((m) => m.id === "gemini-4-carbon")!;
	assert.equal(agyModelName(carbon, "low"), "Gemini 4 Carbon (Low)");
	assert.equal(agyModelName(carbon, "xhigh"), "Gemini 4 Carbon (High)");
	assert.equal(agyModelName(carbon, "max"), "Gemini 4 Carbon (High)");
	assert.equal(agyModelName(carbon, undefined), "Gemini 4 Carbon (Medium)");
});

test("agyModels keeps only Gemini ids Pi's google catalog knows, with agy's levels", () => {
	const models = agyModels(parseAgyModels(AGY_MODELS_OUTPUT));
	assert.deepEqual(models.map((m) => m.id), ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
	const carbon = models.find((m) => m.id === "gemini-4-carbon")!;
	assert.equal(carbon.thinkingLevelMap?.xhigh, null);
	assert.equal(carbon.thinkingLevelMap?.high, "high");
	assert.equal(carbon.thinkingLevelMap?.off, null);
	assert.ok(carbon.contextWindow > 0);
	assert.equal(carbon.cost.input, 0);
});

test("claudeModels mirror Pi's anthropic catalog at zero cost", () => {
	const models = claudeModels();
	assert.ok(models.some((m) => m.id === "claude-opus-5-5"));
	assert.ok(models.every((m) => m.cost.output === 0));
});

test("engineFor routes by id prefix", () => {
	assert.equal(engineFor("claude-sonnet-5-5"), "claude");
	assert.equal(engineFor("gemini-4-neon"), "agy");
});
