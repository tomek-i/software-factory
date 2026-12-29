import type { Gate, GateMode, RunState } from "@factory/shared";
import { describe, expect, it } from "vitest";
import { Store, type DecisionActor, type DecisionOutcome } from "../store/store.js";
import { healthReport } from "./health.js";

const MINUTE = 60_000;
const START = Date.parse("2026-11-01T00:00:00.000Z");
const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();

function setup() {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "demo", repo_path: "/repo" });
  /** A run that moved through `path`, a minute a move, started `start` minutes in. */
  const run = (path: RunState[], options: { start?: number; cost?: number; data?: Partial<Record<number, object>> } = {}) => {
    const r = store.createRun({ project_id: project.id, title: "t", issue_number: 1 });
    // Replaces what createRun recorded.
    store.db.prepare("DELETE FROM run_events WHERE run_id = ?").run(r.id);
    const start = options.start ?? 0;
    store.db.prepare("UPDATE runs SET created_at = ?, state = ? WHERE id = ?").run(at(start), path.at(-1), r.id);
    path.forEach((to, i) => {
      store.appendEvent(r.id, path[i - 1] ?? null, to, "moved", options.data?.[i]);
      store.db.prepare("UPDATE run_events SET created_at = ? WHERE id = (SELECT MAX(id) FROM run_events)").run(at(start + i));
    });
    if (options.cost !== undefined) {
      const agent = store.startAgentRun({ run_id: r.id, role: "builder", model: "opus", session_id: null, log_dir: "/logs" });
      store.finishAgentRun(agent.id, { status: "ok", cost_usd: options.cost });
    }
    return r.id;
  };
  /** A decision at the time of the run's move number `move`. */
  const decide = (runId: string, move: number, gate: Gate | "escalation", outcome: DecisionOutcome, actor: DecisionActor, mode: GateMode = "auto", comment = "why") => {
    store.recordDecision({ run_id: runId, gate, mode, outcome, actor, comment });
    store.db.prepare("UPDATE decisions SET created_at = ? WHERE id = (SELECT MAX(id) FROM decisions)").run(at(move));
  };
  return { store, project, run, decide, report: (since?: string) => healthReport(store, project, { since }) };
}

const TO_PR: RunState[] = ["intake", "triage", "build", "gate", "review", "capture", "pr"];
const MERGED: RunState[] = [...TO_PR, "merge", "learn", "done"];

describe("healthReport", () => {
  it("counts a first pass only for a run that reached its PR without going back to the builder", () => {
    const { run, report } = setup();
    run(MERGED);
    // At its PR, still going on: it has passed.
    run([...TO_PR, "needs_human"]);
    // A failed gate, and confirmed findings.
    run(["intake", "triage", "build", "gate", "build", "gate", "review", "capture", "pr"]);
    run(["intake", "triage", "build", "gate", "review", "build", "gate", "review", "capture", "pr"]);
    // Never reached a PR: ended after it was built; rejected before; still building.
    run(["intake", "triage", "build", "gate", "needs_human", "cancelled"]);
    run(["intake", "triage", "rejected"]);
    run(["intake", "triage", "build"]);

    expect(report()).toMatchObject({ runs: 7, merged: 1, ended: 2, firstPass: { count: 2, of: 5 } });
  });

  it("does not count continuing a stopped build as going back, but a human sending it back as one", () => {
    const { run, report } = setup();
    run(["intake", "triage", "build", "needs_human", "build", "gate", "review", "capture", "pr"]);
    expect(report()).toMatchObject({ firstPass: { count: 1, of: 1 }, rework: { runs: 1, fixRounds: 0 } });
    run(["intake", "triage", "build", "gate", "review", "needs_human", "build", "gate", "review", "capture", "pr"]);
    expect(report()).toMatchObject({ firstPass: { count: 1, of: 2 }, rework: { runs: 2, fixRounds: 1 } });
  });

  it("tells fix rounds from re-syncs, and keeps a first pass that re-synced later", () => {
    const { run, report } = setup();
    run([...TO_PR, "merge", "build", "gate", "review", "capture", "pr", "merge", "needs_human", "build"]);
    run(["intake", "triage", "build", "gate", "build", "gate", "build", "gate"]);
    run(["intake", "triage"]);
    expect(report()).toMatchObject({ firstPass: { count: 1, of: 1 }, rework: { runs: 2, fixRounds: 2, resyncs: 2 } });
  });

  it("takes the median and the middle half of the merged runs' time from start to done", () => {
    const { store, run, report } = setup();
    for (const minutes of [10, 20, 30, 40, 100]) {
      const id = run(["intake", "done"]);
      store.db.prepare("UPDATE run_events SET created_at = ? WHERE run_id = ? AND to_state = 'done'").run(at(minutes), id);
    }
    run(["intake", "cancelled"]);
    expect(report().toMerge).toEqual({ medianMs: 30 * MINUTE, p25Ms: 20 * MINUTE, p75Ms: 40 * MINUTE });
  });

  it("ends a merged run when it was done, not at a later cleanup's note, and counts one cancelled while it learned", () => {
    const { run, report } = setup();
    run([...MERGED, "done"], { cost: 1 });
    expect(report().toMerge?.medianMs).toBe(9 * MINUTE);
    run([...TO_PR, "merge", "learn", "cancelled"], { cost: 2 });
    expect(report()).toMatchObject({ merged: 2, ended: 0, cost: { mergedUsd: 3, endedUsd: 0 }, toMerge: { medianMs: 8.5 * MINUTE } });
  });

  it("counts a PR merged on GitHub before its own stage as reached", () => {
    const { run, report } = setup();
    run(["intake", "triage", "build", "gate", "review", "needs_human", "done"]);
    run(["intake", "triage", "build", "gate", "build", "gate", "needs_human", "done"]);
    expect(report()).toMatchObject({ merged: 2, firstPass: { count: 1, of: 2 } });
  });

  it("keeps the cost of merged runs apart from those that ended without one, and leaves out those going on", () => {
    const { run, report } = setup();
    run(MERGED, { cost: 4 });
    run(MERGED, { cost: 6 });
    run(["intake", "triage", "rejected"], { cost: 1 });
    run(["intake", "failed"], { cost: 2 });
    run(["intake", "triage", "build"], { cost: 50 });
    expect(report()).toMatchObject({ merged: 2, ended: 2, cost: { mergedUsd: 10, endedUsd: 3 } });
  });

  it("counts per gate how often a human overrode the agent's decision", () => {
    const { run, decide, report } = setup();
    // The agent let it through at merge; the PR was closed on GitHub instead.
    const a = run([...TO_PR, "merge", "cancelled"]);
    decide(a, 7, "triage", "proceed", "agent");
    decide(a, 7, "merge", "proceed", "agent");
    decide(a, 8, "merge", "reject", "human");
    // Held at triage: approved once, sent back once, rejected once, and one still waiting.
    const b = run(["intake", "triage", "needs_human", "build"]);
    decide(b, 2, "triage", "escalate", "system");
    decide(b, 3, "triage", "approve", "human");
    const c = run(["intake", "triage", "needs_human", "triage"]);
    decide(c, 2, "triage", "escalate", "system");
    decide(c, 3, "triage", "approve", "human");
    const d = run(["intake", "triage", "needs_human", "rejected"]);
    decide(d, 2, "triage", "escalate", "system");
    decide(d, 3, "triage", "reject", "human");
    decide(run(["intake", "triage", "needs_human"]), 2, "triage", "escalate", "system");

    expect(report().overrides).toEqual([
      { gate: "triage", proceeded: 1, rejected: 0, escalated: 3, approved: 1 },
      { gate: "merge", proceeded: 1, rejected: 1, escalated: 0, approved: 0 },
    ]);
  });

  it("counts an approved merge, which goes back into the merge stage, as let through", () => {
    const { run, decide, report } = setup();
    const id = run([...TO_PR, "merge", "needs_human", "merge"], { data: { 9: { commit: "a".repeat(40) } } });
    decide(id, 8, "merge", "escalate", "system");
    decide(id, 9, "merge", "approve", "human");
    expect(report().overrides).toEqual([{ gate: "merge", proceeded: 0, rejected: 0, escalated: 1, approved: 1 }]);
  });

  it("does not count going back into the merge stage without approving a commit as let through", () => {
    const { run, decide, report } = setup();
    const id = run([...TO_PR, "merge", "needs_human", "merge", "needs_human", "rejected"]);
    decide(id, 8, "merge", "escalate", "system");
    decide(id, 9, "merge", "approve", "human");
    decide(id, 10, "merge", "escalate", "system");
    decide(id, 11, "merge", "reject", "human");
    expect(report().overrides).toMatchObject([{ escalated: 2, approved: 0 }]);
  });

  it("counts a PR merged or closed on GitHub at the gate the run waited at", () => {
    const { run, decide, report } = setup();
    const merged = run(["intake", "triage", "build", "gate", "review", "needs_human", "done"]);
    decide(merged, 5, "review", "escalate", "system");
    decide(merged, 6, "merge", "approve", "human");
    // The approver let an earlier commit through; the build after it is what the human closed.
    const closed = run([...TO_PR, "merge", "build", "gate", "review", "needs_human", "cancelled"]);
    decide(closed, 7, "merge", "proceed", "agent");
    decide(closed, 11, "review", "escalate", "system");
    decide(closed, 12, "merge", "reject", "human");
    expect(report().overrides).toEqual([
      { gate: "review", proceeded: 0, rejected: 0, escalated: 2, approved: 1 },
      { gate: "merge", proceeded: 1, rejected: 0, escalated: 0, approved: 0 },
    ]);
  });

  it("leaves out what the agent did not decide: other gate modes, hard rules, untrusted authors, escalations outside a gate", () => {
    const { run, decide, report } = setup();
    const id = run(["intake", "triage", "needs_human", "build"]);
    for (const [mode, comment] of [["human", "gate is set to human"], ["auto", "hard rule: touches .github/"], ["auto", "2 findings; hard rule: new dependency"], ["auto", "@mallory is not a trusted author; triage said APPROVE"]] as const) {
      decide(id, 2, "triage", "escalate", "system", mode, comment);
      decide(id, 3, "triage", "approve", "human", mode);
    }
    decide(id, 3, "triage", "proceed", "system", "always");
    // No agent decides at the PR gate, though it records one in auto mode.
    decide(id, 3, "pr", "proceed", "agent");
    decide(id, 3, "escalation", "approve", "human", "human");
    expect(report().overrides).toEqual([]);
  });

  it("leaves out a merge held for open feedback on the PR, but not one the approver held", () => {
    const { run, decide, report } = setup();
    const held = (data?: object) => {
      const id = run([...TO_PR, "merge", "needs_human", "merge"], { data: { 8: data ?? {}, 9: { commit: "a".repeat(40) } } });
      decide(id, 8, "merge", "escalate", "system");
      decide(id, 9, "merge", "approve", "human");
    };
    held({ openFeedback: { threads: [], checks: [] } });
    expect(report().overrides).toEqual([]);
    held();
    expect(report().overrides).toMatchObject([{ gate: "merge", escalated: 1, approved: 1 }]);
  });

  it("covers only the runs started since the given time, and is empty without any", () => {
    const { run, report } = setup();
    expect(report()).toEqual({ runs: 0, merged: 0, ended: 0, firstPass: { count: 0, of: 0 }, overrides: [], cost: { mergedUsd: 0, endedUsd: 0 }, rework: { runs: 0, fixRounds: 0, resyncs: 0 } });
    run(MERGED);
    run(MERGED, { start: 60 });
    expect(report(at(60))).toMatchObject({ since: at(60), runs: 1, merged: 1 });
  });
});
