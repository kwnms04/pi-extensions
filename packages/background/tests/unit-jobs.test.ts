import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createJobManager, formatDuration, type JobExec, type JobNotification } from "../src/jobs.ts";

function shExec(): JobExec {
	return (cmd, cwd, { onData, signal }) =>
		new Promise((resolve, reject) => {
			const child = spawn("/bin/sh", ["-c", cmd], { cwd, stdio: ["ignore", "pipe", "pipe"] });
			const onAbort = () => child.kill("SIGTERM");
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			child.stdout.on("data", onData);
			child.stderr.on("data", onData);
			child.once("error", (err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			});
			child.once("close", (code) => {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) reject(new Error("aborted"));
				else resolve({ exitCode: code });
			});
		});
}

function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const tick = () => {
			if (pred()) return resolve();
			if (Date.now() > deadline) return reject(new Error("timed out waiting for condition"));
			setTimeout(tick, 15);
		};
		tick();
	});
}

test("start -> notify called once with exit code and tail", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const notes: JobNotification[] = [];
	let clock = 100_000;
	const mgr = createJobManager({ exec: shExec(), notify: (n) => notes.push(n), logDir, now: () => clock });

	const job = mgr.start({ command: 'printf "line1\\nline2\\nline3\\n"; echo "py=$PYTHONUNBUFFERED"', cwd: logDir, name: "hello job" });
	assert.equal(job.id, "bg1");
	assert.equal(job.status, "running");
	clock += 62_000;

	await waitFor(() => notes.length === 1);
	assert.equal(notes.length, 1);
	assert.equal(job.status, "exited");
	assert.equal(job.exitCode, 0);
	assert.equal(notes[0].id, "bg1");
	assert.equal(notes[0].exitCode, 0);
	assert.equal(notes[0].log, job.log);
	assert.match(notes[0].content, /^Background job bg1 \(hello job\) exited with code 0 after 1m02s\./);
	assert.match(notes[0].content, /line3\npy=1/);
	assert.match(notes[0].content, new RegExp(`log: ${job.log.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("non-zero exit notifies with exit code and status reflects it", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const notes: JobNotification[] = [];
	const mgr = createJobManager({ exec: shExec(), notify: (n) => notes.push(n), logDir });

	const job = mgr.start({ command: "echo boom >&2; exit 7", cwd: logDir });
	await waitFor(() => notes.length === 1);
	assert.equal(job.status, "exited");
	assert.equal(job.exitCode, 7);
	assert.equal(notes[0].exitCode, 7);
	assert.match(notes[0].content, /exited with code 7/);
	assert.match(notes[0].content, /boom/);

	const list = mgr.status();
	assert.equal(list.ok, true);
	if (list.ok) assert.match(list.text, /bg1 \[exited 7\]/);
});

test("spawn error transitions to failed and notifies with error", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const notes: JobNotification[] = [];
	const mgr = createJobManager({
		exec: () => Promise.reject(new Error("ENOENT: shell not found")),
		notify: (n) => notes.push(n),
		logDir,
	});

	const job = mgr.start({ command: "echo hi", cwd: logDir, name: "bad shell" });
	await waitFor(() => notes.length === 1);
	assert.equal(job.status, "failed");
	assert.equal(notes[0].exitCode, null);
	assert.match(notes[0].content, /Background job bg1 \(bad shell\) failed after \d+s: ENOENT: shell not found/);
});

test("stop aborts running job without notifying and sets state stopped", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const notes: JobNotification[] = [];
	const mgr = createJobManager({ exec: shExec(), notify: (n) => notes.push(n), logDir });

	const job = mgr.start({ command: "echo started; sleep 30", cwd: logDir, name: "long" });
	const res = mgr.stop(job.id);
	assert.deepEqual(res, { ok: true, text: "Stopped bg1" });
	assert.equal(job.status, "stopped");
	assert.equal(job.controller.signal.aborted, true);
	assert.deepEqual(mgr.stop(job.id), { ok: true, text: "bg1 already stopped" });

	await new Promise((r) => setTimeout(r, 80));
	assert.equal(notes.length, 0);
	assert.equal(mgr.running().length, 0);
});

test("status lists all jobs and returns requested tail lines for one job", async () => {
	const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const notes: JobNotification[] = [];
	let clock = 50_000;
	const mgr = createJobManager({
		exec: (_cmd, _cwd, { onData }) => {
			const lines = Array.from({ length: 30 }, (_, i) => `row-${i + 1}`).join("\n") + "\n";
			onData(Buffer.from(lines));
			return new Promise(() => {});
		},
		notify: (n) => notes.push(n),
		logDir,
		now: () => clock,
	});

	const empty = mgr.status();
	assert.deepEqual(empty, { ok: true, text: "No background jobs." });

	mgr.start({ command: "npm test", cwd: logDir, name: "suite" });
	clock += 62_000;

	const all = mgr.status();
	assert.equal(all.ok, true);
	if (all.ok) assert.equal(all.text, "bg1 [running] suite · 1m02s");

	const tail3 = mgr.status("bg1", 3);
	assert.equal(tail3.ok, true);
	if (tail3.ok) {
		assert.match(tail3.text, /^bg1 \[running\] suite · 1m02s\nlog: .+\nrow-28\nrow-29\nrow-30$/);
	}

	mgr.stopAll();
	assert.equal(mgr.running().length, 0);
	assert.equal(notes.length, 0);
});

test("unknown id returns error for status and stop", () => {
	const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const mgr = createJobManager({ exec: () => new Promise(() => {}), notify: () => {}, logDir });

	const s = mgr.status("bg99");
	assert.equal(s.ok, false);
	if (!s.ok) assert.match(s.error, /No background job bg99/);

	const k = mgr.stop("bg99");
	assert.equal(k.ok, false);
	if (!k.ok) assert.match(k.error, /No background job bg99/);
});

test("rejects commands starting with sleep used as a timer", () => {
	const logDir = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
	const mgr = createJobManager({ exec: () => new Promise(() => {}), notify: () => {}, logDir });

	for (const cmd of ["sleep 5", "  sleep 1.5s && echo hi", "sleep 2m; ls", "sleep 10\necho done"]) {
		assert.throws(() => mgr.start({ command: cmd, cwd: logDir }), /Don't start a job with sleep to wait/);
	}
	assert.equal(mgr.running().length, 0);

	// Non-leading sleep is allowed.
	const ok = mgr.start({ command: "echo hi && sleep 1", cwd: logDir });
	assert.equal(ok.id, "bg1");
	mgr.stopAll();
});

test("formatDuration formats seconds, padded minutes, and hours", () => {
	assert.equal(formatDuration(5_000), "5s");
	assert.equal(formatDuration(62_000), "1m02s");
	assert.equal(formatDuration(3_665_000), "1h01m");
});
