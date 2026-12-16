import type { FactoryConfig } from "@factory/shared";
import type { AgentRun, RunEvent, Store } from "../store/store.js";

/** Which budget stopped a run: the whole run's (`budget.run_usd`) or its current round's (`budget.round_usd`). */
export type BudgetLimit = "run" | "round";

/** The limits a run is held to, in USD; a missing one is no limit. */
export interface BudgetLimits {
  run_usd?: number;
  round_usd?: number;
}

/** What a set of agent turns cost, by what they were for. */
export interface Spend {
  totalUsd: number;
  /** The builder's turns, including its answers to review notes, and the rounds they fell in. */
  builder: { usd: number; rounds: number };
  /** The review lenses and the verifier. */
  reviews: number;
  /** Triage, refine and the spec critic. */
  planning: number;
  /** Any other role (capture, approver, learner), by role. */
  other: Record<string, number>;
  /** Which groups ran at all, so a group whose turns reported no cost still shows. */
  ran: { builder: boolean; reviews: boolean; planning: boolean };
}

/** Why a run stopped at its budget; recorded as the parking event's `data.budget`. */
export interface BudgetReached {
  limit: BudgetLimit;
  spentUsd: number;
  maxUsd: number;
  spend: Spend;
  /** The round's limit, when it is reached too: raising only the run's would stop the run again at once. */
  also?: { limit: "round"; spentUsd: number; maxUsd: number };
}

const PLANNING = ["triage", "refine", "critic"];

/**
 * When each of the run's rounds started. A round starts when the run moves into build, unless a
 * human sends it there from a stop in build, or from a stop at its budget (which the loops check
 * before they go back to build): that carries on the same round, so resuming cannot reset the
 * round's spend; only a raise lifts its limit. Before the first build there is no round yet, and the
 * planning turns count as the current one.
 */
export function roundStarts(events: RunEvent[]): string[] {
  const starts: string[] = [];
  let parked: RunEvent | undefined;
  for (const event of events) {
    if (event.to_state === "needs_human" && event.from_state !== "needs_human") parked = event;
    if (event.to_state !== "build") continue;
    const budgetStop = (parked?.data as { budget?: unknown } | null | undefined)?.budget !== undefined;
    if (event.from_state === "needs_human" && (parked?.from_state === "build" || budgetStop)) continue;
    starts.push(event.created_at);
  }
  return starts;
}

/** What `agents` cost, by group. `starts` (roundStarts) counts the rounds the builder's turns fell in. */
export function spendOf(agents: AgentRun[], starts: string[]): Spend {
  const spend: Spend = { totalUsd: 0, builder: { usd: 0, rounds: 0 }, reviews: 0, planning: 0, other: {}, ran: { builder: false, reviews: false, planning: false } };
  const builderRounds = new Set<number>();
  for (const agent of agents) {
    const usd = agent.cost_usd ?? 0;
    spend.totalUsd += usd;
    if (agent.role === "builder") {
      spend.builder.usd += usd;
      spend.ran.builder = true;
      builderRounds.add(starts.findLastIndex((s) => s <= agent.started_at));
    } else if (agent.role === "verifier" || agent.role.startsWith("reviewer")) {
      spend.reviews += usd;
      spend.ran.reviews = true;
    } else if (PLANNING.includes(agent.role)) {
      spend.planning += usd;
      spend.ran.planning = true;
    } else spend.other[agent.role] = (spend.other[agent.role] ?? 0) + usd;
  }
  spend.builder.rounds = builderRounds.size;
  return spend;
}

/**
 * The run's limits: the config's, each replaced for this run by the latest raise a human gave for it
 * (`factory approve --budget`, recorded on the resume's event as `data.raisedBudget`).
 */
export function budgetLimits(config: FactoryConfig, events: RunEvent[]): BudgetLimits {
  const limits: BudgetLimits = { ...config.budget };
  for (const event of events) {
    if (event.from_state !== "needs_human") continue;
    const raised = (event.data as { raisedBudget?: Record<string, unknown> } | null)?.raisedBudget;
    for (const key of ["run_usd", "round_usd"] as const) {
      const value = raised?.[key];
      if (typeof value === "number" && value > 0) limits[key] = value;
    }
  }
  return limits;
}

/** The run's spend in total and in its current round. */
export function runSpend(store: Store, runId: string, events = store.listEvents(runId)): { run: Spend; round: Spend } {
  const agents = store.listAgentRuns(runId);
  const starts = roundStarts(events);
  const since = starts.at(-1);
  return { run: spendOf(agents, starts), round: spendOf(since ? agents.filter((a) => a.started_at >= since) : agents, starts) };
}

/** Every limit in `limits` that `spend` has reached, the run's first. A limit is reached at its amount. */
export function reachedLimits(limits: BudgetLimits, spend: { run: Spend; round: Spend }): Omit<BudgetReached, "also">[] {
  return [
    ...(limits.run_usd !== undefined && spend.run.totalUsd >= limits.run_usd ? [{ limit: "run" as const, spentUsd: spend.run.totalUsd, maxUsd: limits.run_usd, spend: spend.run }] : []),
    ...(limits.round_usd !== undefined && spend.round.totalUsd >= limits.round_usd
      ? [{ limit: "round" as const, spentUsd: spend.round.totalUsd, maxUsd: limits.round_usd, spend: spend.round }]
      : []),
  ];
}

/**
 * Whether the run has reached a limit, the run's first, with the round's as `also` when both are:
 * what parks it before its next agent turn. With no budget in the config this reads nothing.
 */
export function budgetReached(store: Store, config: FactoryConfig, runId: string): BudgetReached | undefined {
  if (config.budget.run_usd === undefined && config.budget.round_usd === undefined) return undefined;
  const events = store.listEvents(runId);
  const [first, second] = reachedLimits(budgetLimits(config, events), runSpend(store, runId, events));
  if (!first) return undefined;
  return second ? { ...first, also: { limit: "round", spentUsd: second.spentUsd, maxUsd: second.maxUsd } } : first;
}

export const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * The parking reason, e.g. "budget reached: $10.40 of $10.00 (builder $7.10 over 3 rounds, reviews
 * $2.60, planning $0.70)". waitingOn reads the numbers from the event's data, not from this text.
 */
export function budgetReason(reached: BudgetReached): string {
  const { spend } = reached;
  const parts = [
    ...(spend.ran.builder ? [`builder ${usd(spend.builder.usd)} over ${spend.builder.rounds} round${spend.builder.rounds === 1 ? "" : "s"}`] : []),
    ...(spend.ran.reviews ? [`reviews ${usd(spend.reviews)}`] : []),
    ...(spend.ran.planning ? [`planning ${usd(spend.planning)}`] : []),
    ...Object.entries(spend.other)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([role, cost]) => `${role} ${usd(cost)}`),
  ];
  const what = reached.limit === "run" ? "budget reached" : "round budget reached";
  const also = reached.also ? `; round budget reached too: ${usd(reached.also.spentUsd)} of ${usd(reached.also.maxUsd)} in this round` : "";
  return `${what}: ${usd(reached.spentUsd)} of ${usd(reached.maxUsd)}${parts.length ? ` (${parts.join(", ")})` : ""}${also}`;
}
