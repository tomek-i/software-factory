import { factoryConfigSchema, type RunState } from "@factory/shared";
import { describe, expect, it, vi } from "vitest";
import { stageSetup } from "../../test/stage-setup.js";
import type { AgentRun, RunEvent } from "../store/store.js";
import { budgetLimits, budgetReached, budgetReason, roundStarts, spendOf, type Spend } from "./budget.js";
import type { Evidence } from "./transitions.js";

const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

let ids = 0;
function event(from: RunState | null, to: RunState, minute: number, data: unknown = null): RunEvent {
  return { id: ++ids, run_id: "r", from_state: from, to_state: to, reason: "", data, created_at: at(minute) };
}

function agent(role: string, minute: number, cost: number | null): AgentRun {
  return {
    id: `a${++ids}`,
    run_id: "r",
    role,
    model: null,
    effort: null,
    session_id: null,
    status: "ok",
    cost_usd: cost,
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    turns: null,
    context_peak_tokens: null,
    context_final_tokens: null,
    log_path: null,
    excerpt: null,
    pid: null,
    started_at: at(minute),
    ended_at: null,
  };
}

const config = (budget: Record<string, number> = {}) => factoryConfigSchema.parse({ version: 1, budget });

describe("roundStarts", () => {
  it("starts a round at each move into build, but not when a human only resumes a build that was parked", () => {
    const events = [
      event(null, "intake", 0),
      event("intake", "triage", 1),
      event("triage", "build", 2),
      event("build", "gate", 3),
      event("gate", "build", 4),
      event("build", "needs_human", 5),
      event("needs_human", "build", 6),
      event("build", "gate", 7),
      event("gate", "review", 8),
      event("review", "needs_human", 9),
      event("needs_human", "build", 10),
    ];

    expect(roundStarts(events)).toEqual([at(2), at(4), at(10)]);
    expect(roundStarts(events.slice(0, 2))).toEqual([]);
  });

  it("carries the round on when a human sends a run that stopped at its budget back to build, from wherever it stopped", () => {
    const events = [
      event("critic", "build", 1),
      event("build", "gate", 2),
      // The gate failed, and the round's spend stopped the run before the loop back to build.
      event("gate", "needs_human", 3, { budget: { limit: "round", spentUsd: 3.5, maxUsd: 3 } }),
      event("needs_human", "build", 4, { gate: "escalation" }),
      event("build", "gate", 5),
      event("gate", "build", 6),
    ];

    expect(roundStarts(events)).toEqual([at(1), at(6)]);
  });
});

describe("spendOf", () => {
  it("groups the spend into builder (with its rounds), reviews, planning and the other roles; no cost counts as 0", () => {
    const starts = [at(10), at(20)];
    const spend = spendOf(
      [
        agent("triage", 1, 0.5),
        agent("refine", 2, 0.25),
        agent("critic", 3, null),
        agent("builder", 10, 3),
        agent("builder", 11, 1),
        agent("reviewer:code", 15, 0.6),
        agent("verifier", 16, 0.4),
        agent("builder", 20, 2),
        agent("approver", 30, 0.75),
        agent("capture", 31, 0.1),
      ],
      starts,
    );

    expect(spend).toEqual({
      totalUsd: 8.6,
      builder: { usd: 6, rounds: 2 },
      reviews: 1,
      planning: 0.75,
      other: { approver: 0.75, capture: 0.1 },
      ran: { builder: true, reviews: true, planning: true },
    });
  });
});

describe("budgetLimits", () => {
  it("takes the config's limits, each replaced by the latest raise a human gave the run", () => {
    const events = [
      event("review", "needs_human", 1, { budget: { limit: "run", spentUsd: 6, maxUsd: 5 } }),
      event("needs_human", "review", 2, { gate: "escalation", raisedBudget: { run_usd: 8 } }),
      event("review", "needs_human", 3),
      event("needs_human", "review", 4, { gate: "escalation", raisedBudget: { round_usd: 4 } }),
      event("review", "needs_human", 5),
      event("needs_human", "review", 6, { gate: "escalation", raisedBudget: { run_usd: 12 } }),
    ];

    expect(budgetLimits(config({ run_usd: 5, round_usd: 2 }), events)).toEqual({ run_usd: 12, round_usd: 4 });
    expect(budgetLimits(config({ run_usd: 5 }), events.slice(0, 1))).toEqual({ run_usd: 5 });
    expect(budgetLimits(config(), [])).toEqual({});
  });
});

describe("budgetReason", () => {
  const spend = (patch: Partial<Spend>): Spend => ({
    totalUsd: 0,
    builder: { usd: 0, rounds: 0 },
    reviews: 0,
    planning: 0,
    other: {},
    ran: { builder: false, reviews: false, planning: false },
    ...patch,
  });

  it("says what was spent of the limit and on what", () => {
    const reached = {
      limit: "run" as const,
      spentUsd: 10.4,
      maxUsd: 10,
      spend: spend({ builder: { usd: 7.1, rounds: 3 }, reviews: 2.6, planning: 0.7, ran: { builder: true, reviews: true, planning: true } }),
    };
    expect(budgetReason(reached)).toBe("budget reached: $10.40 of $10.00 (builder $7.10 over 3 rounds, reviews $2.60, planning $0.70)");
  });

  it("names the round limit, one round, the other roles, and leaves out groups that did not run", () => {
    const reached = { limit: "round" as const, spentUsd: 4.25, maxUsd: 4, spend: spend({ builder: { usd: 3.5, rounds: 1 }, other: { capture: 0.25, approver: 0.5 }, ran: { builder: true, reviews: false, planning: false } }) };
    expect(budgetReason(reached)).toBe("round budget reached: $4.25 of $4.00 (builder $3.50 over 1 round, approver $0.50, capture $0.25)");
    expect(budgetReason({ limit: "run", spentUsd: 0, maxUsd: 1, spend: spend({}) })).toBe("budget reached: $0.00 of $1.00");
  });
});

describe("budgetReached and StageContext.overBudget", () => {
  /** A run in `state` whose agents cost what `costs` says, each started after the run entered build. */
  function spent(budget: Record<string, number>, costs: [string, number][], state: RunState = "review") {
    const s = stageSetup({ budget });
    for (const [role, cost] of costs) {
      const a = s.store.startAgentRun({ run_id: s.run.id, role, model: "opus", session_id: null, log_dir: "/logs" });
      s.store.finishAgentRun(a.id, { status: "ok", cost_usd: cost });
    }
    return { ...s, current: s.at(state) };
  }

  it("reads nothing and parks nothing while no budget is set", () => {
    const { store, ctx, current } = spent({}, [["builder", 100]]);
    const listEvents = vi.spyOn(store, "listEvents");

    expect(ctx.overBudget(current)).toBe(false);
    expect(listEvents).not.toHaveBeenCalled();
    expect(store.getRun(current.id)!.state).toBe("review");
  });

  it("parks a run that reached its budget for a human, with the numbers on the event", () => {
    const { store, ctx, current, lastMove } = spent({ run_usd: 5 }, [
      ["triage", 1],
      ["builder", 4],
    ]);

    expect(ctx.overBudget(current)).toBe(true);

    expect(store.getRun(current.id)).toMatchObject({ state: "needs_human", parked_from: "review", waiting_gate: null });
    expect(lastMove()).toMatchObject({
      from_state: "review",
      to_state: "needs_human",
      reason: "budget reached: $5.00 of $5.00 (builder $4.00 over 1 round, planning $1.00)",
      data: { budget: { limit: "run", spentUsd: 5, maxUsd: 5 } },
    });
  });

  it("lets a run under both limits go on, and checks the run's limit before the round's", () => {
    const under = spent({ run_usd: 5, round_usd: 3 }, [["builder", 2.99]]);
    expect(budgetReached(under.store, under.ctx.deps.config, under.run.id)).toBeUndefined();

    const both = spent({ run_usd: 5, round_usd: 3 }, [["builder", 6]]);
    expect(budgetReached(both.store, both.ctx.deps.config, both.run.id)).toMatchObject({ limit: "run", spentUsd: 6, maxUsd: 5, also: { limit: "round", spentUsd: 6, maxUsd: 3 } });

    const round = spent({ run_usd: 10, round_usd: 3 }, [["builder", 6]]);
    const reached = budgetReached(round.store, round.ctx.deps.config, round.run.id);
    expect(reached).toMatchObject({ limit: "round", spentUsd: 6, maxUsd: 3 });
    expect(reached?.also).toBeUndefined();
  });

  it("parks before a loop back to build (gate, review or merge) when the round that ends there reached its limit", async () => {
    const { store, ctx, current, lastMove } = spent({ round_usd: 3 }, [
      ["builder", 2],
      ["verifier", 1.5],
    ]);
    const park = vi.fn();
    // Never read: the budget stops the run before the move that needs it.
    const evidence = {} as Evidence;

    expect(await ctx.loopBack(current, "the verifier confirmed 1 of 1 blocking findings", { round: 1 }, evidence, "reviews", "reviews still have confirmed findings", park)).toBeUndefined();

    expect(park).not.toHaveBeenCalled();
    expect(store.getRun(current.id)).toMatchObject({ state: "needs_human", parked_from: "review", build_iterations: 0, review_rounds: 0 });
    expect(lastMove()).toMatchObject({ from_state: "review", reason: "round budget reached: $3.50 of $3.00 (builder $2.00 over 1 round, reviews $1.50)" });
  });

  it("says in the reason when the round's limit is reached too", () => {
    const { ctx, current, lastMove } = spent({ run_usd: 5, round_usd: 3 }, [["builder", 6]]);

    ctx.overBudget(current);

    expect(lastMove()).toMatchObject({
      reason: "budget reached: $6.00 of $5.00 (builder $6.00 over 1 round); round budget reached too: $6.00 of $3.00 in this round",
      data: { budget: { limit: "run", also: { limit: "round", spentUsd: 6, maxUsd: 3 } } },
    });
  });
});
