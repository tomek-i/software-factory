import { rmSync } from "node:fs";
import { join } from "node:path";
import { factoryConfigSchema } from "@factory/shared";
import { describe, expect, it } from "vitest";
import { buildStep, READY, setup, TRIAGE } from "../../test/driver-setup.js";
import { git, type FakeStep } from "../../test/helpers.js";
import { approve, CODE_PASS, mergeConfig } from "../../test/merge-setup.js";
import { createAgentRunner } from "../agents/runner.js";
import { loadTrustedConfig, trustedReader } from "../config/trusted.js";
import type { GithubPort } from "../github/port.js";
import { waitingOn } from "../service/waiting.js";
import { runCommand, type CommandRunner } from "../util/exec.js";
import { PipelineDriver } from "./driver.js";
import { mergeSlotDir, takeMergeSlot } from "./merge-slot.js";
import { RunMachine } from "./transitions.js";

const otherBuild: FakeStep = {
  files: { "feature.txt": "fixed\n", "other.txt": "other\n" },
  exec: [
    ["git", "add", "-A"],
    ["git", "commit", "-qm", "feat: other"],
  ],
  output: READY,
};

/** One project with issues 12 and 13, a PR for each, and a worker per run. `log` has each re-sync and merge, in order. */
function twoRuns() {
  const s = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS, { output: TRIAGE() }, otherBuild, CODE_PASS], { config: mergeConfig("merge: human") });
  const { store, project, root, remote } = s;
  store.upsertIssue(project.id, { ...store.getIssue(project.id, 12)!, number: 13, title: "Add the other feature" });
  store.setQueued(project.id, 13, true);

  /** Called on each look at PR #7's required checks; they are pending while it says so. */
  const checks: { pending?: () => boolean } = {};
  const log: string[] = [];
  const branches: string[] = [];
  const merged = new Map<number, string>();
  const github: GithubPort = {
    ...s.github,
    findPullRequest: (branch) => (branches.includes(branch) ? 7 + branches.indexOf(branch) : undefined),
    createDraftPullRequest: (pr) => 6 + branches.push(pr.head),
    pullRequestState: (number) => {
      const mergeCommit = merged.get(number);
      const head = mergeCommit ?? git(remote, "rev-parse", `refs/heads/${branches[number - 7]}`);
      return { number, state: mergeCommit ? "merged" : "open", draft: false, head, ...(mergeCommit ? { mergeCommit } : {}) };
    },
    requiredChecks: (number) => (number === 7 && checks.pending?.() ? [{ name: "ci", bucket: "pending" }] : []),
    // As with branch protection that wants an up-to-date branch: anything but a fast-forward is refused.
    mergePullRequest: (number, head) => {
      git(root, "push", "-q", "origin", `${head}:refs/heads/main`);
      merged.set(number, head);
      log.push(`merge #${number}`);
    },
  };
  const read = trustedReader(root, "main");
  const worker = (owner: string) => {
    const run: CommandRunner = (cmd, args, options) => {
      if (cmd === "git" && args[0] === "fetch" && merging) log.push(`re-sync by ${owner}`);
      return runCommand(cmd, args, options);
    };
    const config = loadTrustedConfig(read, "main");
    return new PipelineDriver({ store, project, config, read, runAgent: createAgentRunner({ store, env: s.fake.env }), github, owner, run, watchMs: 50, checksPollMs: 20, checksGraceMs: 0 });
  };
  let merging = false;
  const first = worker("first");
  const second = worker("second");
  return {
    ...s,
    first,
    second,
    log,
    merged,
    checks,
    /** Takes both runs to the merge gate and approves them, #12 first. */
    async approved() {
      const a = first.startRun(12);
      expect(await first.drive(a.id)).toMatchObject({ kind: "parked", state: "needs_human" });
      // #12 waits at its merge gate meanwhile: that must not keep #13 from getting to its own.
      const b = second.startRun(13);
      expect(await second.drive(b.id)).toMatchObject({ kind: "parked", state: "needs_human" });
      expect(store.getRun(b.id)!.waiting_gate).toBe("merge");
      approve(store, a.id);
      await new Promise((r) => setTimeout(r, 5));
      approve(store, b.id);
      merging = true;
      return { a, b };
    },
  };
}

describe("PipelineDriver merge slot: one merge at a time per project", () => {
  it("re-syncs the second run only after the first has merged, with the first's commit in it", async () => {
    const { root, first, second, log, merged, approved } = twoRuns();
    const { a, b } = await approved();

    const outcomes = await Promise.all([first.drive(a.id), second.drive(b.id)]);

    expect(outcomes).toEqual([
      { kind: "finished", state: "done" },
      { kind: "finished", state: "done" },
    ]);
    expect(log).toEqual(["re-sync by first", "merge #7", "re-sync by second", "merge #8"]);
    expect(git(root, "merge-base", merged.get(7)!, merged.get(8)!)).toBe(merged.get(7));
  });

  it("does not merge once it lost its turn while working, and re-syncs with what merged meanwhile", async () => {
    const { project, root, first, second, log, merged, approved, checks } = twoRuns();
    const { a, b } = await approved();
    let other: Promise<unknown> | undefined;
    // As after a sleep: #12's lease runs out while it waits for its checks, past its re-sync, and #13 merges meanwhile.
    checks.pending = () => {
      if (!other) {
        rmSync(join(mergeSlotDir(project), "slot.lock"));
        other = second.drive(b.id);
      }
      return !merged.has(8);
    };

    expect(await first.drive(a.id)).toEqual({ kind: "finished", state: "done" });
    expect(await other).toEqual({ kind: "finished", state: "done" });

    expect(log).toEqual(["re-sync by first", "re-sync by second", "merge #8", "re-sync by first", "merge #7"]);
    expect(git(root, "merge-base", merged.get(7)!, merged.get(8)!)).toBe(merged.get(8));
  });

  it("says which issue a waiting run merges after, and stops waiting at once when cancelled, leaving nothing behind", async () => {
    const { store, project, second, log, approved } = twoRuns();
    const { b } = await approved();
    const slot = (await takeMergeSlot({ dir: mergeSlotDir(project), runId: "other", issue: 12, readyAt: "2026-01-01T00:00:00Z" }))!;

    const driving = second.drive(b.id);
    const waiting = () => waitingOn(store, project, store.getRun(b.id)!).mergeSlot;
    await expect.poll(waiting, { timeout: 20_000 }).toMatchObject({ after: 12 });
    new RunMachine(store, factoryConfigSchema.parse({ version: 1 })).cancel(b.id, "not needed");

    expect(await driving).toEqual({ kind: "finished", state: "cancelled" });
    expect(waiting()).toBeUndefined();
    expect(log).toEqual([]);
    slot.release();
    // Free for the next: the cancelled run holds no place in the queue.
    const next = await takeMergeSlot({ dir: mergeSlotDir(project), runId: "next", issue: 14, readyAt: "2027-01-01T00:00:00Z" });
    expect(next!.waited).toBe(false);
    next!.release();
  });

  it("leaves a run paused while it waits in the merge stage", async () => {
    const { store, project, second, approved } = twoRuns();
    const { b } = await approved();
    const slot = (await takeMergeSlot({ dir: mergeSlotDir(project), runId: "other", issue: 12, readyAt: "2026-01-01T00:00:00Z" }))!;
    const driving = second.drive(b.id);
    store.setPaused(b.id, true);

    expect(await driving).toMatchObject({ kind: "stopped", state: "merge", paused: true });
    slot.release();
  });
});
