// Model list for the `bridge` provider. Pi's built-in catalogs own the
// metadata; agy only decides which Gemini models are actually available.
import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { AGY_EFFORTS, type AgyModel } from "./agy-models.ts";

export const PROVIDER_ID = "bridge";
export const BRIDGE_API = "pi-bridge";
export type Engine = "claude" | "agy";

export interface BridgeModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: Record<string, string | null>;
	cost: { input: 0; output: 0; cacheRead: 0; cacheWrite: 0 };
}

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

function toBridgeModel(m: Model<any>, thinkingLevelMap = m.thinkingLevelMap as Record<string, string | null> | undefined): BridgeModel {
	return {
		id: m.id,
		name: m.name,
		reasoning: m.reasoning,
		input: [...m.input] as ("text" | "image")[],
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		thinkingLevelMap,
		cost: FREE,
	};
}

export function claudeModels(catalog: Model<any>[] = getBuiltinModels("anthropic")): BridgeModel[] {
	return catalog.map((m) => toBridgeModel(m));
}

/** Gemini models agy offers that Pi's google catalog also knows. */
export function agyModels(available: AgyModel[], catalog: Model<any>[] = getBuiltinModels("google")): BridgeModel[] {
	const byId = new Map(catalog.map((m) => [m.id, m]));
	const out: BridgeModel[] = [];
	for (const a of available) {
		const m = byId.get(a.id);
		if (!m) continue;
		const map: Record<string, string | null> = { off: null, minimal: null };
		for (const level of AGY_EFFORTS) map[level] = a.levels[level] ? level : null;
		out.push(toBridgeModel(m, map));
	}
	return out;
}

/** Claude ids start with `claude-`; everything else in the bridge comes from agy. */
export function engineFor(modelId: string): Engine {
	return modelId.startsWith("claude-") ? "claude" : "agy";
}
