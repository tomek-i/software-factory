import type { FactoryConfig } from "@factory/shared";
import type { PromptRole, RunSoFar } from "../agents/prompts.js";
import type { Run, Store } from "../store/store.js";
import { budgetLimits } from "./budget.js";

/** What the agents of a run have cost so far, in USD. A turn with no recorded cost counts as nothing. */
export function runCost(store: Store, runId: string): number {
  return store.listAgentRuns(runId).reduce((sum, a) => sum + (a.cost_usd ?? 0), 0);
}

/** Who a turn is for: a role, or the builder answering review notes in the merge stage. */
export type RunSoFarTurn = PromptRole | "threads";

type Loops = FactoryConfig["loops"];
type Counters = Pick<Run, "round" | "build_iterations" | "review_rounds" | "critic_rounds" | "resync_rounds">;

/**
 * One sentence on where the run is, for the loops that mean something to `turn`. Caps count total
 * attempts (`capProblem` in transitions.ts), so a counter of k is attempt k + 1 of at most the cap;
 * the settler can grant a round past it.
 */
export function roundLine(run: Counters, loops: Loops, turn: RunSoFarTurn): string | undefined {
  const attempt = (again: number, max: number, what: string) => `${what} attempt ${again + 1} of at most ${Math.max(max, again + 1)}`;
  const review = attempt(run.review_rounds, loops.max_review_rounds, "review");
  switch (turn) {
    case "refine":
    case "critic":
      return `This is spec round ${run.critic_rounds + 1} of at most ${loops.max_critic_rounds}.`;
    case "builder": {
      // The loops it has been round; the first build has none.
      const loopsUsed = [
        run.build_iterations > 0 && attempt(run.build_iterations, loops.max_build_iterations, "quality gate"),
        run.review_rounds > 0 && review,
        run.resync_rounds > 0 && attempt(run.resync_rounds, loops.max_resyncs, "re-sync"),
      ].filter((s): s is string => typeof s === "string");
      const round = `You are working towards build round ${run.round + 1}.`;
      return loopsUsed.length ? `${round} Loops used so far: ${loopsUsed.join("; ")}.` : round;
    }
    case "reviewer":
    case "verifier":
    case "capture":
      return `This is round ${run.round}, ${review}.`;
    case "approver":
    case "threads":
      return `This is round ${run.round}, ${attempt(run.resync_rounds, loops.max_resyncs, "merge")}.`;
    default:
      // Triage runs before any loop, and the learner after the run: only the cost means anything.
      return undefined;
  }
}

/**
 * The "Run so far" section's numbers for a turn about to start, all from the store: never from the
 * worktree or the run folder, which a branch or an agent can write. The run is read afresh, so the
 * counters are current.
 */
export function runSoFar(store: Store, config: FactoryConfig, runId: string, turn: RunSoFarTurn): RunSoFar {
  const run = store.getRun(runId);
  if (!run) throw new Error(`run ${runId} not found`);
  const round = roundLine(run, config.loops, turn);
  // With what a human raised it to for this run, as the check before the turn reads it.
  const budgetUsd = budgetLimits(config, store.listEvents(runId)).run_usd;
  return { costUsd: runCost(store, runId), ...(round ? { round } : {}), ...(budgetUsd !== undefined ? { budgetUsd } : {}) };
}
