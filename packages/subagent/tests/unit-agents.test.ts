import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeAgentAccess, discoverAgents, parseAgentMarkdown } from "../src/agents.ts";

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
		["explorer:user", "neon:builtin", "reviewer:user"],
	);
	assert.equal(untrusted.projectDir, undefined);
	assert.equal(untrusted.errors.length, 0);

	const trusted = discoverAgents({ cwd, projectTrusted: true, env });
	assert.deepEqual(
		trusted.agents.map((a) => `${a.name}:${a.source}`),
		["explorer:user", "implementer:project", "neon:builtin", "reviewer:project"],
	);
	const reviewer = trusted.agents.find((a) => a.name === "reviewer")!;
	assert.equal(reviewer.description, "project reviewer");
	assert.deepEqual(reviewer.tools, ["read", "grep", "find"]);
	assert.equal(trusted.errors.length, 1);
	assert.match(trusted.errors[0].filePath, /broken\.md$/);
});
