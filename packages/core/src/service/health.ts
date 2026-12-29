import { isTerminal, STAGES, type Gate, type RunState, type Stage } from "@factory/shared";
import type { Decision, Project, RunEvent, Store } from "../store/store.js";
import { median, quantile } from "../util/stats.js";

/** How often a human disagreed with what the agent decided at one gate in `auto` mode. */
export interface GateOverrides {
  gate: Gate;
  /** The agent let the run through, and how often a human then rejected it at this gate. */
  proceeded: number;
  rejected: number;
  /** The agent held the run for a human who has since decided, and how often that human let it through. */
  escalated: number;
  approved: number;
}

/** `factory health`: whether a project's runs succeed. From the store only. */
export interface HealthReport {
  /** Runs started at or after this time, when given. */
  since?: string;
  runs: number;
  /** Its PR was merged, even when the run was cancelled while it learned from it. */
  merged: number;
  /** Failed, rejected or cancelled without a merge. */
  ended: number;
  /**
   * Of the runs that were built and then reached a PR or ended (`of`), those that reached the PR
   * without going back to the builder.
   */
  firstPass: { count: number; of: number };
  overrides: GateOverrides[];
  /** From the start of a run until it was done, for the merged runs; unset without any. */
  toMerge?: { medianMs: number; p25Ms: number; p75Ms: number };
  /** Agent cost of the merged runs, and of the ones that ended without a merge. */
  cost: { mergedUsd: number; endedUsd: number };
  /** Rounds the builder was sent back for, over the runs that were built. */
  rework: { runs: number; fixRounds: number; resyncs: number };
}

/** The health of a project's runs (those started since `since`, an ISO time, when given). */
export function healthReport(store: Store, project: Project, options: { since?: string } = {}): HealthReport {
  const runs = store.listRuns({ project_id: project.id }).filter((r) => !options.since || r.created_at >= options.since);
  const report: HealthReport = {
    ...(options.since ? { since: options.since } : {}),
    runs: runs.length,
    merged: 0,
    ended: 0,
    firstPass: { count: 0, of: 0 },
    overrides: [],
    cost: { mergedUsd: 0, endedUsd: 0 },
    rework: { runs: 0, fixRounds: 0, resyncs: 0 },
  };
  const gates = new Map<Gate, GateOverrides>();
  const times: number[] = [];
  for (const run of runs) {
    const events = store.listEvents(run.id);
    const cost = store.listAgentRuns(run.id).reduce((sum, a) => sum + (a.cost_usd ?? 0), 0);
    // The first move into it: a cleanup later adds notes to a finished run, from `done` to `done`.
    const merged = events.find((e) => e.to_state === "done") ?? events.find((e) => e.to_state === "learn");
    const over = !merged && isTerminal(run.state);
    if (merged) {
      report.merged++;
      report.cost.mergedUsd += cost;
      times.push(Date.parse(merged.created_at) - Date.parse(run.created_at));
    } else if (over) {
      report.ended++;
      report.cost.endedUsd += cost;
    }
    const builder = builderRounds(events);
    if (builder.built) {
      report.rework.runs++;
      report.rework.fixRounds += builder.fixRounds;
      report.rework.resyncs += builder.resyncs;
      // One still on its way to its PR has not passed or failed yet.
      if (builder.reachedPr || over) report.firstPass.of++;
      if (builder.firstPass) report.firstPass.count++;
    }
    countOverrides(gates, store.listDecisions(run.id), events);
  }
  if (times.length) report.toMerge = { medianMs: median(times), p25Ms: quantile(times, 0.25), p75Ms: quantile(times, 0.75) };
  report.overrides = [...gates.values()].sort((a, b) => STAGES.indexOf(a.gate as Stage) - STAGES.indexOf(b.gate as Stage));
  return report;
}

/**
 * Follows a run through its moves. It was sent back when it enters `build` after having left it for
 * the gate: continuing a build that was interrupted, or that a human resumed, is no new round.
 */
function builderRounds(events: RunEvent[]) {
  const found = { built: false, reachedPr: false, firstPass: false, fixRounds: 0, resyncs: 0 };
  let handedOver = false;
  // The last working stage: a run parked in `merge` and sent back by a human is a re-sync round too.
  let stage: RunState | undefined;
  for (const { to_state: to } of events) {
    if (to === "build") {
      found.built = true;
      if (handedOver) {
        if (stage === "merge") found.resyncs++;
        else found.fixRounds++;
      }
      handedOver = false;
    } else if (to === "gate") handedOver = true;
    // A draft PR is there from the first hand-over, so a human can merge it before the `pr` stage.
    else if ((to === "pr" || to === "done") && !found.reachedPr) {
      found.reachedPr = true;
      found.firstPass = found.fixRounds + found.resyncs === 0;
    }
    if (STAGES.includes(to as Stage)) stage = to;
  }
  return found;
}

/** The gates where a human's decision can follow an agent's: at `pr` no agent decides, whatever its mode. */
const JUDGED: readonly string[] = ["triage", "critic", "review", "merge"] satisfies Gate[];

/**
 * Each agent decision at a gate against what a human did next. A hold is compared with where the run
 * went from there, which is also what a merge or a close on GitHub decides, whatever gate it waited at.
 */
function countOverrides(gates: Map<Gate, GateOverrides>, decisions: Decision[], events: RunEvent[]): void {
  for (const [i, decision] of decisions.entries()) {
    const { gate } = decision;
    if (gate === "escalation" || !JUDGED.includes(gate) || !byAgent(decision, events)) continue;
    const row = gates.get(gate) ?? { gate, proceeded: 0, rejected: 0, escalated: 0, approved: 0 };
    if (decision.outcome === "proceed") {
      row.proceeded++;
      if (gate === "merge" && rejectedMerge(decision, decisions.slice(i + 1), events)) row.rejected++;
    } else {
      const parked = events.findIndex((e) => e.created_at >= decision.created_at && e.to_state === "needs_human");
      const answer = parked < 0 ? undefined : events.slice(parked + 1).find((e) => e.from_state === "needs_human" && e.to_state !== "needs_human");
      if (!answer) continue;
      row.escalated++;
      if (letThrough(answer, gate)) row.approved++;
    }
    gates.set(gate, row);
  }
}

/** The human ended the run at the merge the agent let through, unless the change was built again since. */
function rejectedMerge(proceed: Decision, later: Decision[], events: RunEvent[]): boolean {
  const next = later.find((d) => d.gate === "merge");
  if (next?.actor !== "human" || next.outcome !== "reject") return false;
  return !events.some((e) => e.to_state === "build" && e.created_at >= proceed.created_at && e.created_at <= next.created_at);
}

// As resolveGate and the triage and critic stages word them.
const FORCED = /(?:^|; )(?:hard rule: |@\S+ is not a trusted author)/;

/**
 * The agent only decides in `auto` mode, and a hold there may still come from a hard rule, an
 * untrusted author or open feedback on the PR, which says nothing about the agent.
 */
function byAgent(decision: Decision, events: RunEvent[]): boolean {
  if (decision.outcome === "proceed") return decision.actor === "agent";
  if (decision.outcome !== "escalate" || decision.mode !== "auto" || FORCED.test(decision.comment)) return false;
  const parked = events.find((e) => e.created_at >= decision.created_at && e.to_state === "needs_human");
  return !(parked?.data as { openFeedback?: unknown } | null | undefined)?.openFeedback;
}

/** Whether the human let the run on from `gate`: ending it, or sending it back to an earlier stage, agrees with the hold. */
function letThrough(answer: RunEvent, gate: Gate): boolean {
  const to = answer.to_state;
  if (to === "done") return true;
  // Approving goes back into the merge stage; so does `factory resume --to merge`, which approves nothing and names no commit.
  if (gate === "merge") return to === "merge" && typeof (answer.data as { commit?: unknown } | null)?.commit === "string";
  return STAGES.indexOf(to as Stage) > STAGES.indexOf(gate as Stage);
}
