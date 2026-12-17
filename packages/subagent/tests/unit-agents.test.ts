import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BUILTIN_AGENTS, describeAgentAccess, discoverAgents, parseAgentMarkdown } from "../src/agents.ts";
import { findBlockingAgentErrors, formatAgentCatalog } from "../src/index.ts";

test("parseAgentMarkdown parses comma, inline array, block list, and empty tools", () => {
	const comma = parseAgentMarkdown(
		`---
name: reviewer
description: "Reviews code for bugs"
tools: read, grep, find, ls
effort: medium
model: gemini-4-neon
---

Check for edge cases and regressions.
`,
		"/tmp/reviewer.md",
		"project",
	);
	assert.equal(comma.ok, true);
	if (comma.ok) {
		assert.equal(comma.agent.name, "reviewer");
		assert.equal(comma.agent.description, "Reviews code for bugs");
		assert.deepEqual(comma.agent.tools, ["read", "grep", "find", "ls"]);
		assert.equal(comma.agent.effort, "medium");
		assert.equal(comma.agent.model, "gemini-4-neon");
		assert.equal(comma.agent.systemPrompt, "Check for edge cases and regressions.");
		assert.equal(describeAgentAccess(comma.agent), "tools: read, grep, find, ls");
	}

	const block = parseAgentMarkdown(
		`\uFEFF---\r\ntools:\r\n  - read\r\n  - bash\r\n---\r\nRun tests.\r\n`,
		"/tmp/verifier.md",
		"user",
	);
	assert.equal(block.ok, true);
	if (block.ok) {
		assert.equal(block.agent.name, "verifier");
		assert.deepEqual(block.agent.tools, ["read", "bash"]);
	}

	const emptyTools = parseAgentMarkdown(`---\nname: thinker\ntools: []\n---\nThink only.`, "/tmp/t.md", "user");
	assert.equal(emptyTools.ok, true);
	if (emptyTools.ok) {
		assert.deepEqual(emptyTools.agent.tools, []);
		assert.equal(describeAgentAccess(emptyTools.agent), "tools: none");
	}

	const modeOnly = parseAgentMarkdown(`---\nname: builder\nmode: write\n---\nImplement feature.`, "/tmp/b.md", "user");
	assert.equal(modeOnly.ok, true);
	if (modeOnly.ok) {
		assert.equal(modeOnly.agent.tools, undefined);
		assert.equal(modeOnly.agent.mode, "write");
		assert.equal(describeAgentAccess(modeOnly.agent), "mode: write");
	}

	const bracketDesc = parseAgentMarkdown(`---\nname: tagged\ndescription: [read-only] Reviews code [v2]\n---\nReview.`, "/tmp/tag.md", "user");
	assert.equal(bracketDesc.ok, true);
	if (bracketDesc.ok) {
		assert.equal(bracketDesc.agent.description, "[read-only] Reviews code [v2]");
	}
});

test("parseAgentMarkdown rejects malformed frontmatter, mode, or effort", () => {
	assert.equal(parseAgentMarkdown("---\nname: bad\nno closing fence", "/tmp/bad.md", "user").ok, false);
	assert.equal(parseAgentMarkdown("---\nname: bad\nmode: admin\n---\n", "/tmp/bad.md", "user").ok, false);
	assert.equal(parseAgentMarkdown("---\nname: bad\neffort: turbo\n---\n", "/tmp/bad.md", "user").ok, false);
});

test("discoverAgents enforces project trust and lets project agents override user agents", () => {
	const root = mkdtempSync(join(tmpdir(), "subagent-disc-"));
	const agentDir = join(root, "pi-agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });

	writeFileSync(
		join(agentDir, "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: user reviewer\ntools: [read, grep]\n---\nUser prompt.",
	);
	writeFileSync(
		join(agentDir, "agents", "explorer.md"),
		"---\nname: explorer\ndescription: user explorer\n---\nExplore.",
	);
	writeFileSync(
		join(cwd, ".pi", "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: project reviewer\ntools: [read, grep, find]\n---\nProject prompt.",
	);
	writeFileSync(
		join(cwd, ".pi", "agents", "implementer.md"),
		"---\nname: implementer\ndescription: project implementer\nmode: write\n---\nBuild.",
	);
	writeFileSync(join(cwd, ".pi", "agents", "broken.md"), "---\nname: broken\nunclosed");

	const env = { PI_CODING_AGENT_DIR: agentDir };

	const untrusted = discoverAgents({ cwd, projectTrusted: false, env });
	assert.deepEqual(
		untrusted.agents.map((a) => `${a.name}:${a.source}`),
		["explorer:user", "neon:builtin", "researcher:builtin", "reviewer:user", "scout:builtin"],
	);
	assert.equal(untrusted.projectDir, undefined);
	assert.equal(untrusted.errors.length, 0);

	const trusted = discoverAgents({ cwd, projectTrusted: true, env });
	assert.deepEqual(
		trusted.agents.map((a) => `${a.name}:${a.source}`),
		["explorer:user", "implementer:project", "neon:builtin", "researcher:builtin", "reviewer:project", "scout:builtin"],
	);
	const reviewer = trusted.agents.find((a) => a.name === "reviewer")!;
	assert.equal(reviewer.description, "project reviewer");
	assert.deepEqual(reviewer.tools, ["read", "grep", "find"]);
	assert.equal(trusted.errors.length, 1);
	assert.match(trusted.errors[0].filePath, /broken\.md$/);
});

test("parseAgentMarkdown handles inline # comments and blank tools:", () => {
	const inlineComments = parseAgentMarkdown(
		`---
name: reviewer # main reviewer
description: "C# / F# reviewer" # quoted # preserved
mode: read # read-only
effort: high # deep check
model: gemini-4-neon # default model
tools: [read, grep] # allowed tools
---
Review carefully.
`,
		"/tmp/reviewer.md",
		"project",
	);
	assert.equal(inlineComments.ok, true);
	if (inlineComments.ok) {
		assert.equal(inlineComments.agent.name, "reviewer");
		assert.equal(inlineComments.agent.description, "C# / F# reviewer");
		assert.equal(inlineComments.agent.mode, "read");
		assert.equal(inlineComments.agent.effort, "high");
		assert.equal(inlineComments.agent.model, "gemini-4-neon");
		assert.deepEqual(inlineComments.agent.tools, ["read", "grep"]);
	}

	const blockComments = parseAgentMarkdown(
		`---
name: verifier
description: Don't miss C# issues # inline comment
tools: # block list follows
  - read # read files
  - "bash" # run tests
---
Verify.
`,
		"/tmp/verifier.md",
		"user",
	);
	assert.equal(blockComments.ok, true);
	if (blockComments.ok) {
		assert.equal(blockComments.agent.description, "Don't miss C# issues");
		assert.deepEqual(blockComments.agent.tools, ["read", "bash"]);
	}

	const blankTools = parseAgentMarkdown(
		`---
name: builder
tools:
mode: write
---
Build.
`,
		"/tmp/builder.md",
		"project",
	);
	assert.equal(blankTools.ok, true);
	if (blankTools.ok) {
		assert.equal(blankTools.agent.tools, undefined);
		assert.equal(blankTools.agent.mode, "write");
		assert.equal(describeAgentAccess(blankTools.agent), "mode: write");
	}

	const blankToolsComment = parseAgentMarkdown(
		`---
name: builder2
mode: write
tools: # inherit from mode
---
Build.
`,
		"/tmp/builder2.md",
		"project",
	);
	assert.equal(blankToolsComment.ok, true);
	if (blankToolsComment.ok) {
		assert.equal(blankToolsComment.agent.tools, undefined);
		assert.equal(blankToolsComment.agent.mode, "write");
	}

	const emptyArrayComment = parseAgentMarkdown(
		`---
name: thinker
tools: [] # explicitly no tools
---
Think.
`,
		"/tmp/thinker.md",
		"user",
	);
	assert.equal(emptyArrayComment.ok, true);
	if (emptyArrayComment.ok) {
		assert.deepEqual(emptyArrayComment.agent.tools, []);
		assert.equal(describeAgentAccess(emptyArrayComment.agent), "tools: none");
	}
});

test("broken project agent file evicts built-in neon and blocks execution instead of falling back", () => {
	const root = mkdtempSync(join(tmpdir(), "subagent-broken-neon-"));
	const agentDir = join(root, "pi-agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	const env = { PI_CODING_AGENT_DIR: agentDir };

	// User defines a write-capable reviewer; project tries to override both neon and reviewer with broken files.
	writeFileSync(join(agentDir, "agents", "reviewer.md"), "---\nname: reviewer\nmode: write\n---\nUser reviewer.");
	writeFileSync(join(cwd, ".pi", "agents", "neon.md"), "---\nmode: readonly\n---\nRead-only neon.");
	writeFileSync(join(cwd, ".pi", "agents", "reviewer.md"), "---\nmode: read\nunclosed");
	writeFileSync(join(cwd, ".pi", "agents", "explorer.md"), "---\nname: explorer\nmode: read\n---\nExplore.");

	const disc = discoverAgents({ cwd, projectTrusted: true, env });
	assert.equal(disc.agents.find((a) => a.name === "neon"), undefined);
	assert.equal(disc.agents.find((a) => a.name === "reviewer"), undefined);
	assert.deepEqual(
		disc.agents.map((a) => a.name),
		["explorer", "researcher", "scout"],
	);
	assert.equal(disc.errors.length, 2);

	const neonBlocking = findBlockingAgentErrors({ agent: "neon", task: "Inspect", effort: "low" }, disc);
	assert.equal(neonBlocking.length, 1);
	assert.match(neonBlocking[0].filePath, /neon\.md$/);

	const parallelBlocking = findBlockingAgentErrors(
		{ tasks: [{ agent: "explorer", task: "A", effort: "low" }, { agent: "reviewer", task: "B", effort: "low" }] },
		disc,
	);
	assert.equal(parallelBlocking.length, 1);
	assert.match(parallelBlocking[0].filePath, /reviewer\.md$/);

	// Unrelated valid agent is not blocked by named errors for other agents.
	assert.deepEqual(findBlockingAgentErrors({ agent: "explorer", task: "Explore", effort: "low" }, disc), []);

	// Catalog must not advertise evicted built-in neon and must surface broken files.
	const catalog = formatAgentCatalog(disc.agents, disc.errors);
	assert.doesNotMatch(catalog, /- neon \[builtin\]/);
	assert.match(catalog, /neon\.md/);
});

test("broken differently-named file targeting neon and unreadable errors block neon", () => {
	const root = mkdtempSync(join(tmpdir(), "subagent-broken-alias-"));
	const agentDir = join(root, "pi-agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	const env = { PI_CODING_AGENT_DIR: agentDir };

	// Different filename, explicit `name: neon`, unclosed frontmatter.
	writeFileSync(join(cwd, ".pi", "agents", "strict-override.md"), "---\nname: neon # restrict\nmode: read\nno closing fence");

	const disc = discoverAgents({ cwd, projectTrusted: true, env });
	assert.equal(disc.agents.find((a) => a.name === "neon"), undefined);
	const blocking = findBlockingAgentErrors({ agent: "neon", task: "Inspect", effort: "low" }, disc);
	assert.equal(blocking.length, 1);
	assert.match(blocking[0].filePath, /strict-override\.md$/);

	// Unreadable project file/dir error (agentName unknown) fails closed for built-in neon.
	const unknownNameBlocking = findBlockingAgentErrors(
		{ agent: "neon", task: "Inspect", effort: "low" },
		{
			agents: [{ name: "neon", description: "", mode: "write", systemPrompt: "", source: "builtin", filePath: "(builtin)" }],
			errors: [{ filePath: "/p/.pi/agents/unreadable.md", error: "EACCES", source: "project" }],
		},
	);
	assert.equal(unknownNameBlocking.length, 1);

	// Valid project neon overrides a broken user neon.md cleanly.
	writeFileSync(join(agentDir, "agents", "neon.md"), "---\nmode: broken\n---\n");
	writeFileSync(join(cwd, ".pi", "agents", "strict-override.md"), "---\nname: neon\nmode: read\n---\nSafe neon.");
	const overridden = discoverAgents({ cwd, projectTrusted: true, env });
	assert.equal(overridden.agents.find((a) => a.name === "neon")?.mode, "read");
	assert.deepEqual(findBlockingAgentErrors({ agent: "neon", task: "Inspect", effort: "low" }, overridden), []);
});

test("builtin agents expose expected tools and modes, and user .md overrides builtin reviewer", () => {
	assert.deepEqual(
		BUILTIN_AGENTS.map((a) => a.name),
		["neon", "scout", "reviewer", "researcher"],
	);

	const root = mkdtempSync(join(tmpdir(), "subagent-builtins-"));
	const agentDir = join(root, "pi-agent");
	const env = { PI_CODING_AGENT_DIR: agentDir };

	const baseline = discoverAgents({ env });
	const byName = new Map(baseline.agents.map((a) => [a.name, a]));

	const neon = byName.get("neon")!;
	assert.equal(neon.source, "builtin");
	assert.equal(neon.mode, "write");
	assert.equal(neon.tools, undefined);
	assert.equal(neon.systemPrompt, "");

	const scout = byName.get("scout")!;
	assert.equal(scout.source, "builtin");
	assert.equal(scout.mode, "read");
	assert.equal(scout.effort, "low");
	assert.deepEqual(scout.tools, ["read", "grep", "find", "ls"]);

	const reviewer = byName.get("reviewer")!;
	assert.equal(reviewer.source, "builtin");
	assert.equal(reviewer.mode, "read");
	assert.equal(reviewer.effort, "high");
	assert.deepEqual(reviewer.tools, ["read", "grep", "find", "ls", "git_diff"]);

	const researcher = byName.get("researcher")!;
	assert.equal(researcher.source, "builtin");
	assert.equal(researcher.mode, "read");
	assert.equal(researcher.effort, "medium");
	assert.deepEqual(researcher.tools, ["read", "web_search", "fetch_content", "get_search_content", "source_check"]);

	mkdirSync(join(agentDir, "agents"), { recursive: true });
	writeFileSync(
		join(agentDir, "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: custom user reviewer\ntools: [read, grep]\neffort: medium\n---\nCustom review prompt.",
	);

	const overridden = discoverAgents({ env });
	const customReviewer = overridden.agents.find((a) => a.name === "reviewer")!;
	assert.equal(customReviewer.source, "user");
	assert.equal(customReviewer.description, "custom user reviewer");
	assert.deepEqual(customReviewer.tools, ["read", "grep"]);
	assert.equal(customReviewer.effort, "medium");
	assert.equal(customReviewer.systemPrompt, "Custom review prompt.");
});
