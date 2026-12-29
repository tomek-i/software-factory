import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureConfig, fakeCapture, PLAN, steps } from "../../test/capture-setup.js";
import { buildStep, setup, TRIAGE } from "../../test/driver-setup.js";
import { reviewsPass } from "../../test/helpers.js";
import { loadConfig } from "../config/load.js";
import { ServiceError } from "../service/errors.js";
import { approveRun, continuation, driveIssue, pauseRun, unpauseRun, type DriveNotice, type ServiceContext } from "../service/runs.js";
import type { Run } from "../store/store.js";
import { isAlive } from "../util/process.js";

/** The loop counters and round a pause must leave as they were. */
const counters = (run: Run) => ({ round: run.round, build_iterations: run.build_iterations, review_rounds: run.review_rounds, critic_rounds: run.critic_rounds });

/** Calls `act` once `ready` holds, polling; resolves with what `act` returned. */
function when<T>(ready: () => boolean, act: () => T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!ready()) return;
      clearInterval(timer);
      resolve(act());
    }, 50);
  });
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !isAlive(pid);
}

function contextOf(s: ReturnType<typeof setup>): ServiceContext {
  return { store: s.store, project: s.project, config: loadConfig(s.root) };
}

describe("PipelineDriver: pausing a run", () => {
  it("stops the running agent, leaves the run in its stage, and continues it there once unpaused", async () => {
    const s = setup([{ output: TRIAGE() }, { sleepMs: 30_000 }, buildStep("fixed"), ...reviewsPass()]);
    const { driver, store, fake } = s;
    const ctx = contextOf(s);
    const run = driver.startRun(12);
    const started = Date.now();
    const pausing = when(
      () => store.listAgentRuns(run.id).some((a) => a.role === "builder" && a.status === "running"),
      () => {
        const before = counters(store.getRun(run.id)!);
        pauseRun(ctx, run.id);
        return before;
      },
    );

    const outcome = await driver.drive(run.id);
    const before = await pausing;

    expect(outcome).toMatchObject({ kind: "stopped", state: "build", paused: true });
    expect(Date.now() - started).toBeLessThan(20_000);
    const paused = store.getRun(run.id)!;
    expect(paused).toMatchObject({ state: "build", lease_owner: null, parked_from: null });
    expect(paused.paused_at).not.toBeNull();
    expect(counters(paused)).toEqual(before);
    // Killed for the pause, not failed: nothing counts it as an error or escalates it.
    expect(store.listAgentRuns(run.id).map((a) => [a.role, a.status])).toEqual([
      ["triage", "ok"],
      ["builder", "cancelled"],
    ]);
    expect(store.listEvents(run.id).map((e) => e.to_state)).not.toContain("needs_human");

    // Still paused: driving it does nothing.
    const calls = fake.calls().length;
    expect(await driver.drive(run.id)).toMatchObject({ kind: "stopped", state: "build", paused: true });
    expect(fake.calls()).toHaveLength(calls);
    expect(store.listAgentRuns(run.id)).toHaveLength(2);

    expect(unpauseRun(ctx, run.id)).toMatchObject({ wasPaused: true, next: "ready" });
    const continued = await driver.drive(run.id);

    expect(continued).toMatchObject({ kind: "parked", state: "needs_human" });
    // Built once, gated once: the pause cost no round.
    expect(store.getRun(run.id)).toMatchObject({ waiting_gate: "review", round: 1, build_iterations: 0, paused_at: null });
    expect(store.listAgentRuns(run.id).map((a) => [a.role, a.status]).slice(0, 3)).toEqual([
      ["triage", "ok"],
      ["builder", "cancelled"],
      ["builder", "ok"],
    ]);
  });

  it("kills the quality gate's check with its whole process tree, and runs the gate again in the same round once unpaused", async () => {
    // The check starts a worker of its own (as a test runner does), says both pids, and hangs; on
    // the next attempt it passes at once.
    const slow = [
      'const fs = require("fs");',
      'if (fs.existsSync("check.pid")) process.exit(0);',
      'const worker = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
      'fs.writeFileSync("check.pid", `${process.pid} ${worker.pid}`);',
      "setTimeout(() => {}, 60000);",
    ].join("\n");
    const config = "version: 1\nchecks:\n  - name: slow\n    run: node slow.js\n    timeout_sec: 120\n    retries: 0\ntrust:\n  authors: [alice]\ngates:\n  triage: auto\n  review: human\n";
    const s = setup([{ output: TRIAGE() }, buildStep("done"), ...reviewsPass()], {
      config,
      files: { "slow.js": slow, ".gitignore": ".factory/runs/\n.worktrees/\ncheck.pid\n" },
    });
    const { driver, store } = s;
    const ctx = contextOf(s);
    const run = driver.startRun(12);
    const pidFile = () => {
      const worktree = store.getRun(run.id)?.worktree_path;
      return worktree ? join(worktree, "check.pid") : undefined;
    };
    const pausing = when(
      () => {
        const file = pidFile();
        return file !== undefined && existsSync(file) && readFileSync(file, "utf8").includes(" ");
      },
      () => {
        const before = counters(store.getRun(run.id)!);
        pauseRun(ctx, run.id);
        return before;
      },
    );

    const outcome = await driver.drive(run.id);
    const before = await pausing;

    expect(outcome).toMatchObject({ kind: "stopped", state: "gate", paused: true });
    const [check, worker] = readFileSync(pidFile()!, "utf8").split(" ").map(Number) as [number, number];
    expect(await gone(check)).toBe(true);
    expect(await gone(worker)).toBe(true);
    const paused = store.getRun(run.id)!;
    expect(paused.state).toBe("gate");
    expect(counters(paused)).toEqual(before);
    // No failed gate, no loop back to the builder, no escalation.
    expect(store.listEvents(run.id).map((e) => e.to_state)).toEqual(["intake", "triage", "build", "gate"]);

    unpauseRun(ctx, run.id);
    await driver.drive(run.id);

    expect(store.getRun(run.id)).toMatchObject({ waiting_gate: "review", round: before.round, build_iterations: 0 });
    expect(store.listEvents(run.id).find((e) => e.to_state === "review")?.reason).toBe(`quality gate passed (round ${before.round})`);
  });
});

describe("PipelineDriver: pausing during capture", () => {
  it("writes no capture report and leaves the PR description alone when paused while the media uploads, and captures again once unpaused", async () => {
    const capture = fakeCapture();
    const s = setup(steps([{ role: "capture", output: PLAN }, { role: "capture", output: PLAN }]), { config: captureConfig(), capture: capture.port });
    const { driver, store, root, edits } = s;
    const ctx = contextOf(s);
    const run = driver.startRun(12);
    const publish = capture.port.publish;
    let paused = false;
    let editsAtPause = 0;
    // The pause lands while the upload runs, after the app was captured.
    capture.port.publish = async (...args) => {
      if (!paused) {
        paused = true;
        editsAtPause = edits.length;
        pauseRun(ctx, run.id);
      }
      return publish(...args);
    };

    const outcome = await driver.drive(run.id);

    expect(outcome).toMatchObject({ kind: "stopped", state: "capture", paused: true });
    expect(existsSync(join(root, ".factory", "runs", run.id, `round-${store.getRun(run.id)!.round}`, "capture-report.md"))).toBe(false);
    expect(edits).toHaveLength(editsAtPause);

    unpauseRun(ctx, run.id);
    expect(await driver.drive(run.id)).toMatchObject({ kind: "parked", reason: "waiting at merge gate: gate is set to human" });
    expect(capture.uploads).toHaveLength(2);
    expect(store.listEvents(run.id).filter((e) => e.to_state === "pr")).toHaveLength(1);
  });
});

describe("pauseRun and unpauseRun", () => {
  it("only marks a run waiting for a human, keeps it paused when approved, and allows pausing twice", () => {
    const s = setup([]);
    const ctx = contextOf(s);
    const run = s.driver.startRun(12);
    s.store.writeState(run.id, "needs_human", { waiting_gate: "triage", parked_from: "triage" });

    const first = pauseRun(ctx, `#12`);
    expect(first).toMatchObject({ already: false, driven: false, run: { state: "needs_human", waiting_gate: "triage" } });
    const again = pauseRun(ctx, run.id);
    expect(again.already).toBe(true);
    // Setting it again keeps when it was first paused.
    expect(again.run.paused_at).toBe(first.run.paused_at);

    const approved = approveRun(ctx, run.id, {});
    expect(approved.run.paused_at).toBe(first.run.paused_at);
    expect(continuation(s.store, s.project, approved.run, approved.to)).toBe("paused");

    expect(unpauseRun(ctx, run.id)).toMatchObject({ wasPaused: true, next: "ready", run: { paused_at: null } });
    expect(unpauseRun(ctx, run.id).wasPaused).toBe(false);

    // A mark left on a run that has ended since was no pause.
    s.store.setPaused(run.id, true);
    s.store.writeState(run.id, "cancelled");
    expect(unpauseRun(ctx, run.id)).toMatchObject({ wasPaused: false, next: "ended", run: { paused_at: null } });
  });

  it("refuses to pause a run that has ended", () => {
    const s = setup([]);
    const ctx = contextOf(s);
    const run = s.driver.startRun(12);
    s.store.writeState(run.id, "cancelled");

    expect(() => pauseRun(ctx, run.id)).toThrow(ServiceError);
    expect(() => pauseRun(ctx, run.id)).toThrow(/has ended \(it is cancelled\)/);
    expect(s.store.getRun(run.id)!.paused_at).toBeNull();
  });

  it("does not drive a paused run a scheduler picked, while running its issue by hand unpauses and drives it", async () => {
    const s = setup([{ output: TRIAGE() }, buildStep("fixed"), ...reviewsPass()]);
    const ctx = contextOf(s);
    const run = s.driver.startRun(12);
    pauseRun(ctx, run.id);
    const notices: DriveNotice[] = [];
    const deps = { owner: "test-pause", env: s.fake.env, github: s.github, onNotice: (n: DriveNotice) => notices.push(n) };

    const picked = await driveIssue(ctx, 12, { runId: run.id, retriage: false }, deps);

    expect(picked.outcome).toMatchObject({ kind: "stopped", state: "intake", paused: true });
    expect(notices).toEqual([]);
    expect(s.fake.calls()).toHaveLength(0);

    // Without a person's word (a scheduler's new start, say), a paused run is left alone.
    const unasked = await driveIssue(ctx, 12, {}, deps);
    expect(unasked.outcome).toMatchObject({ kind: "stopped", state: "intake", paused: true });
    expect(unasked.run.paused_at).not.toBeNull();
    expect(notices).toEqual([]);

    const byHand = await driveIssue(ctx, 12, { unpause: true }, deps);

    expect(notices[0]).toEqual({ type: "unpaused", runId: run.id });
    expect(byHand.outcome).toMatchObject({ kind: "parked", state: "needs_human" });
    expect(byHand.run).toMatchObject({ id: run.id, waiting_gate: "review", paused_at: null });
  });
});
