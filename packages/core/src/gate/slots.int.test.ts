import { execFile, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { repoWithRemote, tempDir } from "../../test/helpers.js";
import { createWorktree } from "../git/worktrees.js";
import { killTree } from "../util/process.js";
import { checkSlotsDir, takeCheckSlot } from "./slots.js";

const here = dirname(fileURLToPath(import.meta.url));
// In-process TypeScript, so the pid a worker writes in its slot is the process the test kills.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const nodeArgs = (worker: string) => ["--conditions=source", "--import", tsx, join(here, "..", "..", "test", worker)];

/** A check that sleeps a while and then records when it ran, one JSON line per run. */
function recorder(dir: string, sleepMs: number) {
  const script = join(dir, "record.mjs");
  const log = join(dir, "record.jsonl");
  writeFileSync(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      "const start = Date.now();",
      `await new Promise((resolve) => setTimeout(resolve, ${sleepMs}));`,
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ start, end: Date.now() }) + "\\n");`,
    ].join("\n"),
  );
  const runs = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { start: number; end: number })
      .sort((a, b) => a.start - b.start);
  return { run: `node "${script}"`, runs };
}

/**
 * A check that waits until another one is running too, and records whether it met one. Waiting for
 * each other, not for a fixed time, so a slow machine that starts one much later still passes.
 */
function meeting(dir: string, waitMs: number) {
  const script = join(dir, "meet.mjs");
  const log = join(dir, "meet.jsonl");
  const started = join(dir, "started");
  mkdirSync(started);
  writeFileSync(
    script,
    [
      'import { appendFileSync, readdirSync, writeFileSync } from "node:fs";',
      `const started = ${JSON.stringify(started)};`,
      'writeFileSync(`${started}/${process.pid}`, "");',
      `const deadline = Date.now() + ${waitMs};`,
      "const met = () => readdirSync(started).length > 1;",
      "while (!met() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));",
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(met()) + "\\n");`,
    ].join("\n"),
  );
  return { run: `node "${script}"`, met: () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as boolean) };
}

/** Two processes, each with its own run's worktree, that reach the quality gate at the same moment. */
async function twoGates(env: NodeJS.ProcessEnv, run: string) {
  const { root } = repoWithRemote({ "README.md": "# demo\n", ".factory/config.yaml": "version: 1\nchecks: []\n" });
  const start = String(Date.now() + 5_000);
  await Promise.all(
    ["run-1-a", "run-2-b"].map((runId, n) => {
      const wt = createWorktree({ root, runId, branch: `factory/${n + 1}-x`, defaultBranch: "main" });
      const roundDir = join(root, ".factory", "runs", runId, "round-1");
      return promisify(execFile)(process.execPath, [...nodeArgs("gate-worker.ts"), wt.path, roundDir, start, run], { env });
    }),
  );
}

describe("check slots across processes", () => {
  it("never lets two processes run their checks at once with the default of one slot", async () => {
    const data = tempDir();
    const check = recorder(tempDir(), 3_000);
    await twoGates({ ...process.env, FACTORY_DATA_DIR: data, FACTORY_CHECK_SLOTS: "" }, check.run);
    const [a, b] = check.runs();
    expect(b!.start).toBeGreaterThanOrEqual(a!.end);
    // Both gave their slot back.
    expect(readdirSync(checkSlotsDir({ FACTORY_DATA_DIR: data }))).toEqual([]);
  });

  it("lets two processes run their checks at once with two slots", async () => {
    const data = tempDir();
    writeFileSync(join(data, "machine.json"), JSON.stringify({ check_slots: 2 }));
    const check = meeting(tempDir(), 30_000);
    await twoGates({ ...process.env, FACTORY_DATA_DIR: data, FACTORY_CHECK_SLOTS: "" }, check.run);
    // With one slot the first check would give up waiting before the second one starts.
    expect(check.met()).toEqual([true, true]);
  });

  it("frees the slot of a process killed while holding it", async () => {
    const data = tempDir();
    const holder = spawn(process.execPath, nodeArgs("slot-holder-worker.ts"), {
      env: { ...process.env, FACTORY_DATA_DIR: data, FACTORY_CHECK_SLOTS: "" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("held")) resolve();
        });
        holder.on("exit", (code) => reject(new Error(`the holder exited (${code}) before it took a slot`)));
      });
      const dir = checkSlotsDir({ FACTORY_DATA_DIR: data });
      // Taken: a waiter that gives up quickly does not get it.
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      await expect(takeCheckSlot({ dir, count: 1, pollMs: 20, signal: controller.signal })).rejects.toThrow("cancelled");

      const exited = new Promise((resolve) => holder.once("exit", resolve));
      killTree(holder.pid!);
      await exited;
      // No cleanup by hand: the next taker gets the slot.
      const slot = await takeCheckSlot({ dir, count: 1, pollMs: 20, leaseMs: 2_000 });
      slot.release();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      if (holder.exitCode === null) killTree(holder.pid!);
    }
  });
});
