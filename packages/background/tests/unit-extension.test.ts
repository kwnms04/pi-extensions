import assert from "node:assert/strict";
import { test } from "node:test";
import registerBackground from "../src/index.ts";

test("registers bg_run, bg_status, bg_kill tools, /bg command, and session lifecycle hooks", async () => {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const events = new Map<string, Array<(ev: any, ctx: any) => void>>();

	const piMock = {
		on: (event: string, fn: (ev: any, ctx: any) => void) => {
			events.set(event, [...(events.get(event) ?? []), fn]);
			return () => {};
		},
		registerTool: (def: any) => {
			tools.set(def.name, def);
		},
		registerCommand: (name: string, def: any) => {
			commands.set(name, def);
		},
		getSettings: () => ({}),
		sendMessage: () => {},
	};

	registerBackground(piMock as any);

	assert.deepEqual([...tools.keys()], ["bg_run", "bg_status", "bg_kill"]);
	assert.equal(tools.get("bg_run").executionMode, "sequential");
	assert.ok(tools.get("bg_run").promptSnippet);
	assert.ok(Array.isArray(tools.get("bg_run").promptGuidelines) && tools.get("bg_run").promptGuidelines.length >= 3);
	assert.ok(commands.has("bg"));
	assert.ok(events.has("session_start"));
	assert.ok(events.has("session_shutdown"));

	const notifications: Array<{ msg: string; level?: string }> = [];
	const widgets: Array<{ key: string; lines: string[] | undefined }> = [];
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			notify: (msg: string, level?: string) => notifications.push({ msg, level }),
			setWidget: (key: string, lines: string[] | undefined) => widgets.push({ key, lines }),
		},
	};

	for (const fn of events.get("session_start") ?? []) fn({}, ctx);
	assert.deepEqual(widgets.at(-1), { key: "background-jobs", lines: undefined });

	// Sleep timer rejected with isError.
	const sleepRes = await tools.get("bg_run").execute("call1", { command: "sleep 10" }, undefined, undefined, ctx);
	assert.equal(sleepRes.isError, true);

	// Unknown ids return isError on bg_status and bg_kill.
	const statusErr = await tools.get("bg_status").execute("call2", { id: "bg99" }, undefined, undefined, ctx);
	assert.equal(statusErr.isError, true);
	const killErr = await tools.get("bg_kill").execute("call3", { id: "bg99" }, undefined, undefined, ctx);
	assert.equal(killErr.isError, true);

	// /bg command notifies empty list and usage for /bg kill without id.
	const bgCmd = commands.get("bg");
	await bgCmd.handler("", ctx);
	assert.equal(notifications.at(-1)?.msg, "No background jobs.");
	await bgCmd.handler("kill", ctx);
	assert.equal(notifications.at(-1)?.msg, "Usage: /bg kill <id>");
	assert.equal(bgCmd.getArgumentCompletions("k"), null);

	for (const fn of events.get("session_shutdown") ?? []) fn({}, ctx);
});
