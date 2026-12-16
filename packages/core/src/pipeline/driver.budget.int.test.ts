import { describe, expect, it } from "vitest";
import { buildStep, review, reviewConfig, setup, TRIAGE } from "../../test/driver-setup.js";
import { git, REVIEW_PASS } from "../../test/helpers.js";
import { loadConfig } from "../config/load.js";
import { ServiceError } from "../service/errors.js";
import { approveRun, resumeRun, type ServiceContext } from "../service/runs.js";
import { waitingOn } from "../service/waiting.js";

/** One review lens, the review gate at human, and the given budget. */
const budgetConfig = (budget: string) => reviewConfig(`reviews:\n  always: [code]\n  ui: []\nbudget:\n${budget}`);

function budgetSetup(steps: Parameters<typeof setup>[0], budget: string) {
  const s = setup(steps, { config: budgetConfig(budget) });
  const ctx: ServiceContext = { store: s.store, project: s.project, config: loadConfig(s.root) };
  return { ...s, ctx };
}

describe("PipelineDriver", () => {
  describe("budget", () => {
    it("parks a run over budget.run_usd before its next agent turn, keeps the turn that went over, and goes on to a raised budget", async () => {
      const { driver, store, project, fake, prs, remote, ctx } = budgetSetup(
        [
          { output: TRIAGE(), costUsd: 1 },
          { ...buildStep("fixed"), costUsd: 5 },
          { role: "reviewer-code", output: review("CHANGES", "major"), costUsd: 2.5 },
        ],
        "  run_usd: 5\n",
      );
      const run = driver.startRun(12);

      const outcome = await driver.drive(run.id);

      // The builder's turn took the run over its budget and still finished: its commit is pushed and the PR opened.
      expect(outcome).toEqual({ kind: "parked", state: "needs_human", reason: "budget reached: $6.00 of $5.00 (builder $5.00 over 1 round, planning $1.00)" });
      expect(fake.calls().map((c) => c.role)).toEqual(["triage", "builder"]);
      expect(prs).toHaveLength(1);
      const { worktree_path, branch } = store.getRun(run.id)!;
      expect(git(remote, "rev-parse", `refs/heads/${branch}`)).toBe(git(worktree_path!, "rev-parse", "HEAD"));
      expect(store.getRun(run.id)).toMatchObject({ state: "needs_human", parked_from: "review", waiting_gate: null });
      expect(waitingOn(store, project, store.getRun(run.id)!)).toEqual({ budgetReached: { limit: "run", spentUsd: 6, maxUsd: 5 } });

      // Not a gate: approving needs a raise, and one that does not stop the run again at once.
      expect(() => approveRun(ctx, run.id, {})).toThrow(
        new ServiceError(`Run ${run.id} is not waiting at a gate (it is needs_human). It stopped at its budget: raise it with --budget, or resume it.`),
      );
      expect(() => approveRun(ctx, run.id, { budget: 6 })).toThrow(
        new ServiceError(`Run ${run.id} would stop again at once: --budget $6.00 is not above the $6.00 it has spent.`),
      );

      const approved = approveRun(ctx, run.id, { budget: 8 });

      expect(approved).toMatchObject({ to: "review", raised: { run_usd: 8 } });
      expect(approved.gate).toBeUndefined();
      expect(store.listEvents(run.id).at(-1)).toMatchObject({ from_state: "needs_human", to_state: "review", reason: "human: budget raised to $8.00", data: { raisedBudget: { run_usd: 8 } } });
      expect(store.listDecisions(run.id).at(-1)).toMatchObject({ gate: "escalation", actor: "human", outcome: "approve" });

      // The review runs; its blocking finding would need the verifier, but the run reached the new limit first.
      const again = await driver.drive(run.id);

      expect(again).toEqual({ kind: "parked", state: "needs_human", reason: "budget reached: $8.50 of $8.00 (builder $5.00 over 1 round, reviews $2.50, planning $1.00)" });
      expect(fake.calls().map((c) => c.role)).toEqual(["triage", "builder", "reviewer-code"]);
      expect(store.getRun(run.id)).toMatchObject({ state: "needs_human", parked_from: "review" });
    });

    it("parks a run whose round went over budget.round_usd before a failed gate sends it back to build, and keeps the round until a raise", async () => {
      const { driver, store, fake, ctx } = budgetSetup(
        [
          { output: TRIAGE(), costUsd: 0.5 },
          { ...buildStep("broken"), costUsd: 3.5 },
          { ...buildStep("fixed"), costUsd: 3.2 },
          { role: "reviewer-code", output: REVIEW_PASS, costUsd: 0.4 },
        ],
        "  round_usd: 3\n",
      );
      const run = driver.startRun(12);

      const outcome = await driver.drive(run.id);

      // The build took round 1 over, and the gate failed: the loop back to build would start round 2, so the run stops first.
      const reason = "round budget reached: $3.50 of $3.00 (builder $3.50 over 1 round)";
      expect(outcome).toEqual({ kind: "parked", state: "needs_human", reason });
      expect(fake.calls().map((c) => c.role)).toEqual(["triage", "builder"]);
      expect(store.getRun(run.id)).toMatchObject({ parked_from: "gate", round: 1, build_iterations: 0 });

      // Sent back to the builder as is, it carries on the same round, so it stops again before the turn.
      resumeRun(ctx, run.id, { to: "build", message: "fix the check" });
      const resumed = await driver.drive(run.id);
      expect(resumed).toEqual({ kind: "parked", state: "needs_human", reason });
      expect(fake.calls()).toHaveLength(2);
      expect(store.getRun(run.id)).toMatchObject({ parked_from: "build" });

      // The round's limit stopped it, so that is the one to raise: --budget alone would leave it reached.
      expect(() => approveRun(ctx, run.id, { budget: 20 })).toThrow(
        new ServiceError(`Run ${run.id} would stop again at once: its round budget of $3.00 is reached ($3.50 spent in this round): raise it with --round-budget as well.`),
      );
      expect(() => approveRun(ctx, run.id, { roundBudget: 3.5 })).toThrow(
        new ServiceError(`Run ${run.id} would stop again at once: --round-budget $3.50 is not above the $3.50 it has spent in this round.`),
      );
      expect(approveRun(ctx, run.id, { roundBudget: 8, message: "worth it" })).toMatchObject({ to: "build", raised: { round_usd: 8 } });
      const raised = await driver.drive(run.id);

      // The round goes on with the raised limit: $3.50 + $3.20 + $0.40 stays under $8.
      expect(raised).toMatchObject({ kind: "parked", state: "needs_human" });
      expect(store.getRun(run.id)).toMatchObject({ waiting_gate: "review" });
      expect(fake.calls().map((c) => c.role)).toEqual(["triage", "builder", "builder", "reviewer-code"]);
    });

    it("starts a new round when a run under budget.round_usd loops back to build, and parks on the new round's spend", async () => {
      const { driver, store, fake } = budgetSetup(
        [
          { output: TRIAGE(), costUsd: 0.5 },
          { ...buildStep("broken"), costUsd: 3.5 },
          { ...buildStep("fixed"), costUsd: 3.2 },
          { role: "reviewer-code", output: review("CHANGES", "major"), costUsd: 2 },
        ],
        "  round_usd: 4\n",
      );
      const run = driver.startRun(12);

      const outcome = await driver.drive(run.id);

      // Round 1 stayed under $4; round 2's build and review reach it before the verifier.
      expect(outcome).toEqual({ kind: "parked", state: "needs_human", reason: "round budget reached: $5.20 of $4.00 (builder $3.20 over 1 round, reviews $2.00)" });
      expect(fake.calls().map((c) => c.role)).toEqual(["triage", "builder", "builder", "reviewer-code"]);
      expect(store.getRun(run.id)).toMatchObject({ parked_from: "review", round: 2 });
    });

    it("names both limits when both are reached, and only lets the run go on once both are raised", async () => {
      const { driver, store, project, fake, ctx } = budgetSetup(
        [
          { output: TRIAGE(), costUsd: 1 },
          { ...buildStep("fixed"), costUsd: 5 },
          { role: "reviewer-code", output: review("CHANGES", "major"), costUsd: 2.5 },
        ],
        "  run_usd: 5\n  round_usd: 4\n",
      );
      const run = driver.startRun(12);

      const outcome = await driver.drive(run.id);

      expect(outcome).toEqual({
        kind: "parked",
        state: "needs_human",
        reason: "budget reached: $6.00 of $5.00 (builder $5.00 over 1 round, planning $1.00); round budget reached too: $5.00 of $4.00 in this round",
      });
      expect(waitingOn(store, project, store.getRun(run.id)!)).toEqual({
        budgetReached: { limit: "run", spentUsd: 6, maxUsd: 5, also: { limit: "round", spentUsd: 5, maxUsd: 4 } },
      });
      expect(() => approveRun(ctx, run.id, {})).toThrow(/It stopped at its budget: raise it with --budget and --round-budget, or resume it\.$/);

      // Raising only the run's limit would let it stop again at once on the round's, without a turn.
      expect(() => approveRun(ctx, run.id, { budget: 25 })).toThrow(
        new ServiceError(`Run ${run.id} would stop again at once: its round budget of $4.00 is reached ($5.00 spent in this round): raise it with --round-budget as well.`),
      );
      expect(store.getRun(run.id)!.state).toBe("needs_human");

      expect(approveRun(ctx, run.id, { budget: 8, roundBudget: 7 })).toMatchObject({ to: "review", raised: { run_usd: 8, round_usd: 7 } });
      expect(store.listEvents(run.id).at(-1)).toMatchObject({ reason: "human: budget raised to $8.00 and round budget raised to $7.00" });
      const again = await driver.drive(run.id);

      // The review ran, up to the new limits, which its spend reached before the verifier.
      expect(fake.calls().map((c) => c.role)).toEqual(["triage", "builder", "reviewer-code"]);
      expect(again).toEqual({
        kind: "parked",
        state: "needs_human",
        reason: "budget reached: $8.50 of $8.00 (builder $5.00 over 1 round, reviews $2.50, planning $1.00); round budget reached too: $7.50 of $7.00 in this round",
      });
    });
  });
});
