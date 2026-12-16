// Model list for the `bridge` provider (Claude only). Pi's catalog supplies
// metadata; Claude Code's supportedModels() adds account-available models.
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

export const PROVIDER_ID = "bridge";
export const BRIDGE_API = "pi-bridge";

export interface BridgeModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	thinkingLevelMap?: ThinkingLevelMap;
	cost: { input: 0; output: 0; cacheRead: 0; cacheWrite: 0 };
}

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

function toBridgeModel(m: Model<any>, thinkingLevelMap = m.thinkingLevelMap): BridgeModel {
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

function modelFamilyAndVersion(id: string) {
	const match = /^claude-([a-z]+)(?:-(\d+)(?:-(\d{1,2})(?=-|$))?)?(?:-|$)/u.exec(id);
	return match && { family: match[1], version: Number(match[2] ?? 0) * 100 + Number(match[3] ?? 0) };
}

function nearestCatalogModel(id: string, catalog: readonly BridgeModel[]): BridgeModel | undefined {
	const target = modelFamilyAndVersion(id);
	let nearest: BridgeModel | undefined;
	let distance = Infinity;
	let smallest: BridgeModel | undefined;
	for (const model of catalog) {
		if (!smallest || model.contextWindow < smallest.contextWindow || (model.contextWindow === smallest.contextWindow && model.maxTokens < smallest.maxTokens)) smallest = model;
		const candidate = modelFamilyAndVersion(model.id);
		if (!candidate || candidate.family !== target?.family) continue;
		const gap = target.version ? Math.abs(target.version - candidate.version) : -candidate.version;
		if (gap < distance) {
			nearest = model;
			distance = gap;
		}
	}
	return nearest ?? smallest;
}

/** Merge Pi's bundled and live Anthropic catalogs with Claude Code's supportedModels(). */
export function mergeClaudeModels(
	bundled: readonly BridgeModel[],
	live: readonly Model<any>[],
	supported: readonly ModelInfo[],
): BridgeModel[] {
	const catalog = new Map(bundled.map((m) => [m.id, m]));
	for (const m of live) catalog.set(m.id, toBridgeModel(m));
	const reference = [...catalog.values()];

	const rows = new Map<string, ModelInfo>();
	for (const row of supported) {
		const id = row.resolvedModel ?? row.value;
		if (!id.startsWith("claude-")) continue;
		const previous = rows.get(id);
		if (!previous || row.value === id || previous.value === "default") rows.set(id, row);
	}

	for (const [id, row] of rows) {
		const existing = catalog.get(id);
		if (existing && row.value !== id) continue;
		const metadata = existing ?? nearestCatalogModel(id, reference);
		if (!metadata) continue;

		let thinkingLevelMap = metadata.thinkingLevelMap;
		if (row.supportedEffortLevels) {
			const efforts = new Set(row.supportedEffortLevels);
			const inherited = typeof thinkingLevelMap === "object" ? thinkingLevelMap : undefined;
			thinkingLevelMap = {
				off: existing ? inherited?.off : null,
				minimal: null,
				low: efforts.has("low") ? "low" : null,
				medium: efforts.has("medium") ? "medium" : null,
				high: efforts.has("high") ? "high" : null,
				xhigh: efforts.has("xhigh") ? "xhigh" : null,
				max: efforts.has("max") ? "max" : null,
			};
		} else if (!existing && metadata.reasoning) {
			const inherited = typeof thinkingLevelMap === "object" ? thinkingLevelMap : undefined;
			thinkingLevelMap = { ...inherited, off: null };
		}

		catalog.set(id, {
			...metadata,
			id,
			name: row.displayName || metadata.name,
			thinkingLevelMap,
			reasoning: metadata.reasoning || Boolean(row.supportedEffortLevels?.length),
			cost: FREE,
		});
	}
	return [...catalog.values()];
}
