import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo, Query } from "@anthropic-ai/claude-agent-sdk";
import type { Model, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { probeClaudeModels } from "../src/engine.ts";
import { ClaudeBridge } from "../src/index.ts";
import { type BridgeModel, claudeModels, mergeClaudeModels } from "../src/models.ts";

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

function makeModel(overrides: Partial<BridgeModel> & { id: string; name: string }): BridgeModel {
	return {
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 200_000,
		maxTokens: 32_000,
		cost: FREE,
		...overrides,
	};
}

test("claudeModels mirror Pi's anthropic catalog at zero cost", () => {
	const models = claudeModels();
	assert.ok(models.some((m) => m.id === "claude-opus-5-5"));
	assert.ok(models.every((m) => m.cost.output === 0));
});

test("mergeClaudeModels merges live catalog, adds account models, maps effort levels, and filters aliases", () => {
	const bundled: BridgeModel[] = [
		makeModel({ id: "claude-haiku-4-5", name: "Haiku 4.5", reasoning: false, contextWindow: 200_000, maxTokens: 16_000 }),
		makeModel({ id: "claude-opus-5-5", name: "Opus 5.5", contextWindow: 1_000_000, maxTokens: 64_000, thinkingLevelMap: { off: "off", high: "high" } }),
	];
	const live = [
		{ id: "claude-opus-5-5", name: "Opus 5.5 Live", reasoning: true, input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
	] as unknown as Model<any>[];
	const supported: ModelInfo[] = [
		// Unresolved non-claude alias should be ignored.
		{ value: "default", displayName: "Default", description: "" },
		// Alias pointing to an existing model should not overwrite its display name.
		{ value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus Alias", description: "" },
		// New model in existing family inherits nearest family limits and maps effort levels.
		{ value: "claude-opus-6-0", displayName: "Claude Opus 6", description: "", supportedEffortLevels: ["low", "high", "xhigh"] },
		// New model in unknown family falls back to smallest catalog limits.
		{ value: "claude-mythos-5-2", displayName: "Claude Mythos 5.2", description: "", supportedEffortLevels: ["medium", "max"] },
	];

	const merged = mergeClaudeModels(bundled, live, supported);
	const byId = new Map(merged.map((m) => [m.id, m]));

	assert.equal(byId.has("default"), false);
	assert.equal(byId.get("claude-opus-5-5")?.name, "Opus 5.5 Live");
	assert.equal(byId.get("claude-opus-5-5")?.maxTokens, 128_000);
	assert.equal(byId.get("claude-opus-5-5")?.cost.output, 0);

	const opus6 = byId.get("claude-opus-6-0");
	assert.ok(opus6);
	assert.equal(opus6.name, "Claude Opus 6");
	assert.equal(opus6.contextWindow, 1_000_000);
	assert.equal(opus6.maxTokens, 128_000);
	assert.deepEqual(opus6.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: "xhigh",
		max: null,
	});

	const mythos = byId.get("claude-mythos-5-2");
	assert.ok(mythos);
	assert.equal(mythos.contextWindow, 200_000);
	assert.equal(mythos.maxTokens, 16_000);
	assert.equal(mythos.reasoning, true);
	assert.equal(mythos.thinkingLevelMap?.max, "max");
	assert.equal(mythos.thinkingLevelMap?.high, null);
});

test("probeClaudeModels returns supportedModels with isolated options and closes probe", async () => {
	let closed = false;
	let capturedOptions: Record<string, unknown> | undefined;
	const fakeQuery = (({ options }: { options?: Record<string, unknown> }) => {
		capturedOptions = options;
		return {
			supportedModels: async () => [{ value: "claude-opus-6-0", displayName: "Claude Opus 6", description: "" }],
			close: () => {
				closed = true;
			},
		} as unknown as Query;
	}) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query;

	const models = await probeClaudeModels({ executable: "/usr/bin/claude", cwd: "/tmp", query: fakeQuery });
	assert.equal(models.length, 1);
	assert.equal(models[0].value, "claude-opus-6-0");
	assert.equal(closed, true);
	assert.deepEqual(capturedOptions?.tools, []);
	assert.equal(capturedOptions?.strictMcpConfig, true);
	assert.deepEqual(capturedOptions?.settingSources, []);
	assert.equal(capturedOptions?.persistSession, false);
});

test("probeClaudeModels aborts on timeout and still closes probe", async () => {
	let closed = false;
	const fakeQuery = (() => ({
		supportedModels: () => new Promise<ModelInfo[]>(() => {}),
		close: () => {
			closed = true;
		},
	}) as unknown as Query) as unknown as typeof import("@anthropic-ai/claude-agent-sdk").query;

	await assert.rejects(
		probeClaudeModels({ executable: "/usr/bin/claude", cwd: "/tmp", timeoutMs: 25, query: fakeQuery }),
		/timed out/,
	);
	assert.equal(closed, true);
});

test("ClaudeBridge fetchModels updates provider models on refresh and keeps previous list on failure", async () => {
	let registered: Provider | undefined;
	const pi = {
		registerProvider(p: Provider) {
			registered = p;
		},
	} as unknown as ExtensionAPI;

	let shouldFail = false;
	const bridge = new ClaudeBridge(pi, {
		probeModels: async () => {
			if (shouldFail) throw new Error("probe failed");
			return [{ value: "claude-opus-6-0", displayName: "Claude Opus 6", description: "", supportedEffortLevels: ["high", "max"] }];
		},
	});
	bridge.config = { enabled: true, fastMode: false, modelEffortOverrides: {}, env: {}, debug: false };
	bridge.claudeExe = "/usr/bin/claude";
	bridge.claudeReady = () => true;
	bridge.register("test");

	assert.ok(registered?.refreshModels);
	const beforeCount = registered.getModels().length;

	await registered.refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async ({ update }) => {
			update?.();
			return true;
		},
	});

	assert.equal(registered.getModels().length, beforeCount + 1);
	assert.ok(registered.getModels().some((m) => m.id === "claude-opus-6-0" && m.provider === "bridge"));

	// Re-registering on session_start must keep refreshed models.
	bridge.register("session_start");
	assert.ok(registered.getModels().some((m) => m.id === "claude-opus-6-0" && m.provider === "bridge"));

	shouldFail = true;
	await assert.rejects(
		registered.refreshModels({
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async ({ update }) => {
				update?.();
				return true;
			},
		}),
		/probe failed/,
	);
	assert.ok(registered.getModels().some((m) => m.id === "claude-opus-6-0"));
});
