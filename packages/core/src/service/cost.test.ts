import { describe, expect, it } from "vitest";
import { Store, type AgentRunResultPatch } from "../store/store.js";
import { costReport } from "./cost.js";

function setup() {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "demo", repo_path: "/repo" });
  const agent = (runId: string, role: string, patch: Omit<AgentRunResultPatch, "status">) => {
    const a = store.startAgentRun({ run_id: runId, role, model: "opus", session_id: null, log_dir: "/logs" });
    store.finishAgentRun(a.id, { status: "ok", ...patch });
  };
  const run = (createdAt: string) => {
    const r = store.createRun({ project_id: project.id, title: "t", issue_number: 1 });
    store.db.prepare("UPDATE runs SET created_at = ? WHERE id = ?").run(createdAt, r.id);
    return r.id;
  };
  return { store, project, agent, run };
}

describe("costReport", () => {
  it("sums each role's agents, most expensive first, and splits the builder's first turn from later ones", () => {
    const { store, project, agent, run } = setup();
    const a = run("2026-11-01T00:00:00.000Z");
    agent(a, "triage", { cost_usd: 0.5, turns: 4, cache_read_tokens: 1000, cache_write_tokens: 200, output_tokens: 50 });
    agent(a, "builder", { cost_usd: 1.5, turns: 30 });
    agent(a, "builder", { cost_usd: 4, turns: 40 });
    agent(a, "builder", { cost_usd: 3, turns: 20 });
    const b = run("2026-11-02T00:00:00.000Z");
    agent(b, "triage", { cost_usd: 0.25, turns: 2, cache_read_tokens: 500 });
    agent(b, "builder", { cost_usd: 1 });

    const report = costReport(store, project);

    expect(report).toMatchObject({ runs: 2, totalUsd: 10.25 });
    expect(report.roles).toEqual([
      { role: "builder", agentRuns: 4, turns: 90, costUsd: 9.5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      { role: "triage", agentRuns: 2, turns: 6, costUsd: 0.75, cacheReadTokens: 1500, cacheWriteTokens: 200, outputTokens: 50 },
    ]);
    expect(report.builder).toEqual({ first: { count: 2, costUsd: 2.5 }, followUps: { count: 2, costUsd: 7 } });
    expect(report.medianRunUsd).toBe(5.125);
  });

  it("takes the median of the totals of the runs that ran an agent", () => {
    const { store, project, agent, run } = setup();
    for (const cost of [1, 9, 2]) agent(run("2026-11-01T00:00:00.000Z"), "builder", { cost_usd: cost });
    // Cancelled before any agent ran: counted as a run, but not in what a typical run costs.
    run("2026-11-01T00:00:00.000Z");
    expect(costReport(store, project)).toMatchObject({ runs: 4, medianRunUsd: 2 });
    agent(run("2026-11-01T00:00:00.000Z"), "triage", { cost_usd: 0.5 });
    expect(costReport(store, project).medianRunUsd).toBe(1.5);
  });

  it("counts a first build stopped by the usage limit and continued as one first build", () => {
    const { store, project, run } = setup();
    const id = run("2026-11-01T00:00:00.000Z");
    const builder = (status: "ok" | "rate_limited", cost: number) => {
      const a = store.startAgentRun({ run_id: id, role: "builder", model: "opus", session_id: null, log_dir: "/logs" });
      store.finishAgentRun(a.id, { status, cost_usd: cost });
    };
    builder("rate_limited", 0.75);
    builder("ok", 1);
    builder("ok", 2);

    expect(costReport(store, project).builder).toEqual({ first: { count: 1, costUsd: 1.75 }, followUps: { count: 1, costUsd: 2 } });
  });

  it("covers only runs started since the given time", () => {
    const { store, project, agent, run } = setup();
    agent(run("2026-10-01T00:00:00.000Z"), "builder", { cost_usd: 5 });
    agent(run("2026-11-15T00:00:00.000Z"), "builder", { cost_usd: 2 });

    const report = costReport(store, project, { since: "2026-11-01T00:00:00.000Z" });

    expect(report).toMatchObject({ since: "2026-11-01T00:00:00.000Z", runs: 1, totalUsd: 2, medianRunUsd: 2 });
  });

  it("reports nothing for a project without runs", () => {
    const { store, project } = setup();
    expect(costReport(store, project)).toEqual({
      runs: 0,
      totalUsd: 0,
      medianRunUsd: 0,
      roles: [],
      builder: { first: { count: 0, costUsd: 0 }, followUps: { count: 0, costUsd: 0 } },
    });
  });
});
