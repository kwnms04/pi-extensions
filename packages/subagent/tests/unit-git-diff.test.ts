import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_GIT_DIFF_CHARS, runGitDiff } from "../src/git-diff.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "subagent-git-diff-"));
	git(dir, "init");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "user.name", "Test User");
	mkdirSync(join(dir, "sub"), { recursive: true });
	writeFileSync(join(dir, "a.txt"), "line1\nline2\n");
	writeFileSync(join(dir, "sub", "b.txt"), "hello\n");
	git(dir, "add", ".");
	git(dir, "commit", "-m", "initial commit");
	return dir;
}

test("runGitDiff returns No changes for a clean working tree", async () => {
	const dir = makeRepo();
	try {
		const res = await runGitDiff({ cwd: dir });
		assert.equal(res.isError, false);
		assert.equal(res.text, "No changes.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runGitDiff shows modified files, lists untracked files, supports stat and path filtering", async () => {
	const dir = makeRepo();
	try {
		writeFileSync(join(dir, "a.txt"), "line1\nline2-changed\n");
		writeFileSync(join(dir, "sub", "b.txt"), "hello world\n");
		writeFileSync(join(dir, "untracked-root.txt"), "new file\n");
		writeFileSync(join(dir, "sub", "untracked-sub.txt"), "new sub file\n");

		const full = await runGitDiff({ cwd: dir });
		assert.equal(full.isError, false);
		assert.match(full.text, /\+line2-changed/);
		assert.match(full.text, /\+hello world/);
		assert.match(full.text, /Untracked files \(read them with `read`\):/);
		assert.match(full.text, /untracked-root\.txt/);
		assert.match(full.text, /sub\/untracked-sub\.txt/);

		const stat = await runGitDiff({ cwd: dir, stat: true });
		assert.equal(stat.isError, false);
		assert.match(stat.text, /a\.txt\s+\|/);
		assert.match(stat.text, /sub\/b\.txt\s+\|/);
		assert.doesNotMatch(stat.text, /\+line2-changed/);
		assert.match(stat.text, /Untracked files \(read them with `read`\):/);

		const filtered = await runGitDiff({ cwd: dir, path: "sub" });
		assert.equal(filtered.isError, false);
		assert.match(filtered.text, /\+hello world/);
		assert.doesNotMatch(filtered.text, /line2-changed/);
		assert.match(filtered.text, /sub\/untracked-sub\.txt/);
		assert.doesNotMatch(filtered.text, /untracked-root\.txt/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runGitDiff rejects option-like base refs and unknown base refs", async () => {
	const dir = makeRepo();
	try {
		for (const badBase of ["--output=x", "-p", " --output=/tmp/evil"]) {
			const res = await runGitDiff({ cwd: dir, base: badBase });
			assert.equal(res.isError, true);
			assert.match(res.text, /must not start with "-"/);
		}

		const unknown = await runGitDiff({ cwd: dir, base: "nonexistent-ref-12345" });
		assert.equal(unknown.isError, true);
		assert.match(unknown.text, /unknown or invalid base/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runGitDiff reports spawn errors instead of a bad base", async () => {
	const res = await runGitDiff({ cwd: join(tmpdir(), "subagent-missing-dir-does-not-exist") });
	assert.equal(res.isError, true);
	assert.doesNotMatch(res.text, /unknown or invalid base/);
	assert.match(res.text, /ENOENT/);
});

test("runGitDiff errors with git stderr in a non-git directory", async () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-non-repo-"));
	try {
		const res = await runGitDiff({ cwd: dir });
		assert.equal(res.isError, true);
		assert.match(res.text, /not a git repository/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runGitDiff compares a branch plus uncommitted work against a base branch", async () => {
	const dir = makeRepo();
	try {
		const baseBranch = git(dir, "rev-parse", "--abbrev-ref", "HEAD");
		git(dir, "checkout", "-b", "feature");
		writeFileSync(join(dir, "a.txt"), "line1\ncommitted-on-feature\n");
		git(dir, "add", "a.txt");
		git(dir, "commit", "-m", "feature commit");
		writeFileSync(join(dir, "sub", "b.txt"), "uncommitted-on-feature\n");

		const res = await runGitDiff({ cwd: dir, base: baseBranch });
		assert.equal(res.isError, false);
		assert.match(res.text, /\+committed-on-feature/);
		assert.match(res.text, /\+uncommitted-on-feature/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runGitDiff truncates output exceeding the character limit and honors abort signal", async () => {
	const dir = makeRepo();
	try {
		writeFileSync(join(dir, "a.txt"), "x".repeat(MAX_GIT_DIFF_CHARS + 500) + "\n");
		writeFileSync(join(dir, "zz-untracked.txt"), "new\n");
		const truncated = await runGitDiff({ cwd: dir });
		assert.equal(truncated.isError, false);
		assert.match(truncated.text, /zz-untracked\.txt/, "untracked list must survive truncation");
		assert.match(truncated.text, /truncated \d+ chars/);
		assert.match(truncated.text, /stat: true/);
		assert.match(truncated.text, /path/);

		const ac = new AbortController();
		ac.abort();
		const aborted = await runGitDiff({ cwd: dir, signal: ac.signal });
		assert.equal(aborted.isError, true);
		assert.match(aborted.text, /aborted/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
