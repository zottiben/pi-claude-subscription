// End-to-end tests that drive the real `pi` binary against a real Claude subscription.
//
// These are NOT part of `npm test`: they need `pi` installed, a logged-in Claude Code, and
// they consume subscription quota. Run them with `npm run test:integration`.
//
// Everything here goes through pi's own CLI rather than calling the extension directly,
// because the failure modes worth catching (extension fails to load, provider never
// registers, the MCP bridge deadlocks, session resume silently loses history) only appear
// once pi is actually driving.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MODEL_IDS_IN_ORDER } from "../../src/models.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXTENSION = join(REPO_ROOT, "src", "index.ts");

/** Cheapest model that still exercises the full path. */
const MODEL = "claude-subscription/claude-haiku-5-5";
const TIMEOUT_MS = 180_000;

interface RunResult {
	stdout: string;
	stderr: string;
	code: number | null;
}

function runPi(args: string[], env: NodeJS.ProcessEnv = {}): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		// -ne disables extension discovery so the developer's own installed extensions
		// (including a published copy of this one) can't influence the result.
		const child = spawn("pi", ["-ne", "-e", EXTENSION, ...args], {
			cwd: REPO_ROOT,
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
		child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });

		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`pi timed out after ${TIMEOUT_MS}ms\nstdout: ${stdout}\nstderr: ${stderr}`));
		}, TIMEOUT_MS);

		child.on("error", (err) => { clearTimeout(timer); reject(err); });
		child.on("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }); });
	});
}

let sessionDir: string;

before(() => {
	sessionDir = mkdtempSync(join(tmpdir(), "claude-subscription-it-"));
});

after(() => {
	rmSync(sessionDir, { recursive: true, force: true });
});

describe("extension registration", { timeout: TIMEOUT_MS }, () => {
	it("registers every catalogue model with pi", async () => {
		const { stdout, code } = await runPi(["--list-models", "claude-subscription"]);
		assert.equal(code, 0);
		// Recent models are absent from the minimum supported pi-ai version, so they
		// only appear if the local fallbacks survive a real registration through pi.
		for (const id of MODEL_IDS_IN_ORDER) {
			assert.match(stdout, new RegExp(`claude-subscription\\s+${id}\\s`), `${id} should be registered`);
		}
	});

	it("registers the 1M context window where the plan allows it", async () => {
		const { stdout } = await runPi(["--list-models", "claude-subscription"]);
		assert.match(stdout, /claude-opus-5-6\s+1M/, "Opus 5.6 always gets 1M");
		assert.match(stdout, /claude-opus-5-5\s+1M/, "Opus 5.5 always gets 1M");
		assert.match(stdout, /claude-opus-5\s+1M/, "Opus 5 always gets 1M");
		assert.match(stdout, /claude-fable-5-2\s+1M/, "Fable 5.2 always gets 1M");
		assert.match(stdout, /claude-fable-5-1\s+1M/, "Fable 5.1 always gets 1M");
		assert.match(stdout, /claude-opus-4-8\s+1M/, "Opus 4.8 always gets 1M");
		assert.match(stdout, /claude-sonnet-5-6\s+1M/, "Sonnet 5.6 always gets 1M");
		assert.match(stdout, /claude-sonnet-5-5\s+1M/, "Sonnet 5.5 always gets 1M");
		assert.match(stdout, /claude-haiku-5-5\s+1M/, "Haiku 5.5 always gets 1M");
		assert.match(stdout, /claude-haiku-4-5\s+200K/, "Haiku 4.5 stays at 200K");
	});
});

for (const id of ["claude-haiku-4-5", "claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
	describe(`provider turn (${id})`, { timeout: TIMEOUT_MS }, () => {
		it("completes a plain turn", async () => {
			const { stdout, code } = await runPi([
				"--model", `claude-subscription/${id}`, "-p", "Reply with exactly the word PONG and nothing else.",
			]);
			assert.equal(code, 0);
			assert.match(stdout, /PONG/);
		});

		// The MCP bridge is the deadlock-prone path: Claude Code requests a tool, pi runs it,
		// and the result has to travel back through a blocked handler.
		it("round-trips a tool call through pi and back", async () => {
			const { stdout, code } = await runPi([
				"--model", `claude-subscription/${id}`, "-p", "Use the bash tool to run 'echo BRIDGE_OK' and tell me the exact output.",
			]);
			assert.equal(code, 0);
			assert.match(stdout, /BRIDGE_OK/);
		});
	});
}

// pi's read and bash tools return up to 50KB, while Claude Code saves an undeclared MCP
// result over 50,000 characters to a file and shows the model only a 2KB preview.
describe("large tool results", { timeout: TIMEOUT_MS }, () => {
	it("keeps a full-size pi tool result inline for the model", async () => {
		const rows = Array.from({ length: 1_800 }, (_, i) => `row ${String(i + 1).padStart(4, "0")} ${randomBytes(10).toString("hex")}`);
		const file = join(sessionDir, "large.txt");
		writeFileSync(file, `${rows.join("\n")}\n`);
		const { stdout, code } = await runPi([
			"--no-session", "--model", MODEL,
			"-p", `Call the read tool exactly once on ${file}, with no offset or limit, and call no other tool. Then reply with only the token on row 1500.`,
		]);
		assert.equal(code, 0);
		assert.match(stdout, new RegExp(rows[1_499].split(" ")[2]), "row 1500 lies beyond the preview");
	});
});

describe("session continuity", { timeout: TIMEOUT_MS }, () => {
	it("carries history across turns, so Claude Code sees the conversation", async () => {
		const first = await runPi([
			"--session-dir", sessionDir, "--model", MODEL,
			"-p", "My favourite colour is chartreuse. Reply with just OK.",
		]);
		assert.equal(first.code, 0);

		const second = await runPi([
			"--session-dir", sessionDir, "-c", "--model", MODEL,
			"-p", "What is my favourite colour? Answer in one word.",
		]);
		assert.equal(second.code, 0);
		assert.match(second.stdout, /chartreuse/i, "the rebuilt session must carry the earlier turn");
	});
});
