import { describe, expect, it } from "vitest";
import { factoryConfigSchema } from "@factory/shared";
import { Store } from "../store/store.js";
import { roundLine, runCost, runSoFar } from "./run-so-far.js";
import { RunMachine } from "./transitions.js";

const config = factoryConfigSchema.parse({ version: 1, loops: { max_build_iterations: 5, max_review_rounds: 3, max_critic_rounds: 2, max_resyncs: 4 } });
const counters = { round: 0, build_iterations: 0, review_rounds: 0, critic_rounds: 0, resync_rounds: 0 };

describe("roundLine", () => {
  it("gives the first build only its round", () => {
    expect(roundLine(counters, config.loops, "builder")).toBe("You are working towards build round 1.");
  });

  it("gives a builder in a fix round the loops it has been round, as attempts against their caps", () => {
    const line = roundLine({ ...counters, round: 3, build_iterations: 2, review_rounds: 1 }, config.loops, "builder");
    expect(line).toBe("You are working towards build round 4. Loops used so far: quality gate attempt 3 of at most 5; review attempt 2 of at most 3.");
    expect(line).not.toContain("re-sync");
  });

  it("gives the spec roles the spec round", () => {
    expect(roundLine({ ...counters, critic_rounds: 1 }, config.loops, "refine")).toBe("This is spec round 2 of at most 2.");
    expect(roundLine({ ...counters, critic_rounds: 1 }, config.loops, "critic")).toBe("This is spec round 2 of at most 2.");
  });

  it("gives reviewers, the verifier and capture the round and the review loop", () => {
    for (const role of ["reviewer", "verifier", "capture"] as const) {
      expect(roundLine({ ...counters, round: 2, review_rounds: 1 }, config.loops, role)).toBe("This is round 2, review attempt 2 of at most 3.");
    }
  });

  it("gives the merge stage's turns the round and the re-sync loop", () => {
    expect(roundLine({ ...counters, round: 2, resync_rounds: 1 }, config.loops, "approver")).toBe("This is round 2, merge attempt 2 of at most 4.");
    expect(roundLine({ ...counters, round: 2 }, config.loops, "threads")).toBe("This is round 2, merge attempt 1 of at most 4.");
  });

  it("gives triage and the learner no loop at all", () => {
    expect(roundLine({ ...counters, round: 2, review_rounds: 1 }, config.loops, "triage")).toBeUndefined();
    expect(roundLine({ ...counters, round: 2, review_rounds: 1 }, config.loops, "learner")).toBeUndefined();
  });
});

describe("runSoFar", () => {
  it("sums the run's recorded agent costs, null as nothing, and reads the counters from the store", () => {
    const store = new Store(":memory:");
    const project = store.upsertProject({ name: "demo", repo_path: "/repo" });
    const run = store.createRun({ project_id: project.id, title: "t", issue_number: 1 });
    const other = store.createRun({ project_id: project.id, title: "u", issue_number: 2 });
    const agent = (runId: string, cost: number | null) => {
      const a = store.startAgentRun({ run_id: runId, role: "builder", model: "opus", session_id: null, log_dir: "/logs" });
      store.finishAgentRun(a.id, { status: "ok", cost_usd: cost });
    };
    agent(run.id, 1.25);
    agent(run.id, null);
    agent(run.id, 2);
    agent(other.id, 100);
    store.writeState(run.id, run.state, { round: 2, build_iterations: 1 });

    expect(runCost(store, run.id)).toBe(3.25);
    // `run` is the stale row from before the counters moved; the helper reads them afresh.
    expect(runSoFar(store, config, run.id, "builder")).toEqual({
      costUsd: 3.25,
      round: "You are working towards build round 3. Loops used so far: quality gate attempt 2 of at most 5.",
    });
    expect(runSoFar(store, config, run.id, "triage")).toEqual({ costUsd: 3.25 });
  });

  it("gives the run's budget from the config, or what a human raised it to for this run", () => {
    const store = new Store(":memory:");
    const project = store.upsertProject({ name: "demo", repo_path: "/repo" });
    const run = store.createRun({ project_id: project.id, title: "t", issue_number: 1 });
    const budgeted = factoryConfigSchema.parse({ version: 1, budget: { run_usd: 10 } });

    expect(runSoFar(store, config, run.id, "builder")).not.toHaveProperty("budgetUsd");
    expect(runSoFar(store, budgeted, run.id, "builder").budgetUsd).toBe(10);

    store.writeState(run.id, "needs_human", { parked_from: "build" });
    new RunMachine(store, budgeted).resume(run.id, "build", { comment: "go on", data: { raisedBudget: { run_usd: 25 } } });
    expect(runSoFar(store, budgeted, run.id, "builder").budgetUsd).toBe(25);
  });
});
