// Read-only `git_diff` tool for subagents (registered with deferred exposure so
// the parent model does not see it, while subagents can call it via the bridge).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";

export const GIT_DIFF_TOOL_NAME = "git_diff";
export const MAX_GIT_DIFF_CHARS = 50_000;

export const GIT_DIFF_PARAMS = Type.Object({
	base: Type.Optional(
		Type.String({
			description: 'Git ref to compare the working tree against (default "HEAD"; e.g. a branch name or commit SHA).',
		}),
	),
	path: Type.Optional(Type.String({ description: "Limit the diff and untracked files to a specific path." })),
	stat: Type.Optional(Type.Boolean({ description: "Return diffstat summary only instead of the full diff." })),
});

export interface GitDiffOptions {
	cwd: string;
	base?: string;
	path?: string;
	stat?: boolean;
	signal?: AbortSignal;
	maxChars?: number;
}

export interface GitDiffResult {
	text: string;
	isError: boolean;
}

const run = promisify(execFile);

/** Run git without a shell; resolve to stdout or a GitDiffResult error. */
async function git(cwd: string, args: string[], fallback: string, signal?: AbortSignal): Promise<string | GitDiffResult> {
	try {
		const { stdout } = await run("git", args, { cwd, signal, maxBuffer: 32 * 1024 * 1024 });
		return stdout;
	} catch (err) {
		const e = err as NodeJS.ErrnoException & { stderr?: string };
		if (signal?.aborted) return { text: "git_diff aborted.", isError: true };
		if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
			return { text: "git_diff error: diff too large; pass `stat: true` or narrow with `path`.", isError: true };
		}
		// String codes are spawn/OS errors (missing git, bad cwd); numeric codes are git exit statuses.
		if (typeof e.code === "string") return { text: `git_diff error: ${e.message}`, isError: true };
		return { text: e.stderr?.trim() || fallback, isError: true };
	}
}

export async function runGitDiff(opts: GitDiffOptions): Promise<GitDiffResult> {
	const { cwd, signal } = opts;
	const maxChars = opts.maxChars ?? MAX_GIT_DIFF_CHARS;
	const base = (opts.base ?? "HEAD").trim();
	const path = opts.path?.trim();
	if (base.startsWith("-")) return { text: `git_diff error: invalid base ref "${base}" (must not start with "-").`, isError: true };
	if (!base || base.includes("\0") || path?.includes("\0")) return { text: "git_diff error: invalid base ref or path.", isError: true };

	// rev-parse --quiet prints no stderr for a bad ref, only for real failures (e.g. not a repo).
	const unknown = `git_diff error: unknown or invalid base commit "${base}".`;
	const verify = await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`], unknown, signal);
	if (typeof verify !== "string") return verify;

	const pathArgs = path ? ["--", path] : ["--"];
	const sha = verify.trim();
	const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", ...(opts.stat ? ["--stat"] : []), sha, ...pathArgs];
	const [diff, untracked] = await Promise.all([
		git(cwd, diffArgs, "git_diff error: git diff failed.", signal),
		git(cwd, ["ls-files", "--others", "--exclude-standard", ...pathArgs], "git_diff error: git ls-files failed.", signal),
	]);
	if (typeof diff !== "string") return diff;
	if (typeof untracked !== "string") return untracked;

	// Untracked list goes first so truncating a large diff never hides it.
	const files = untracked.split("\n").filter(Boolean);
	const untrackedText = files.length ? `Untracked files (read them with \`read\`):\n${files.map((f) => `- ${f}`).join("\n")}` : "";
	const output = [untrackedText, diff.trimEnd()].filter(Boolean).join("\n\n");
	if (!output) return { text: "No changes.", isError: false };
	if (output.length <= maxChars) return { text: output, isError: false };
	return {
		text: `${output.slice(0, maxChars)}\n\n... [truncated ${output.length - maxChars} chars; pass \`stat: true\` for a summary or \`path\` to narrow the diff]`,
		isError: false,
	};
}
