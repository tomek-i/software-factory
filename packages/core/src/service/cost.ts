import type { AgentRun, Project, Store } from "../store/store.js";

/** What one role's agents cost across the runs a report covers. */
export interface RoleCost {
  /** As recorded: a reviewer's role names its lens. */
  role: string;
  agentRuns: number;
  /** Turns as Claude Code counts them (its num_turns); agent runs from before they were recorded count none. */
  turns: number;
  costUsd: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

/** `factory cost`: where a project's agent spend went. */
export interface CostReport {
  /** Runs started at or after this time, when given. */
  since?: string;
  runs: number;
  totalUsd: number;
  /**
   * Of the totals of the runs that ran an agent, so one expensive run does not hide what a typical
   * run costs, and runs cancelled before any agent ran do not pull it towards nothing.
   */
  medianRunUsd: number;
  /** Most expensive first. */
  roles: RoleCost[];
  /**
   * The builder's first build in each run against its later rounds (fix rounds, re-syncs). The first
   * build is every builder turn up to its first finished one, so a build stopped by the usage limit
   * and continued still counts as one first build. `first.count` is runs, `followUps.count` turns.
   */
  builder: { first: { count: number; costUsd: number }; followUps: { count: number; costUsd: number } };
}

/** The cost of a project's runs (those started since `since`, an ISO time, when given), by role. */
export function costReport(store: Store, project: Project, options: { since?: string } = {}): CostReport {
  const runs = store.listRuns({ project_id: project.id }).filter((r) => !options.since || r.created_at >= options.since);
  const roles = new Map<string, RoleCost>();
  const builder = { first: { count: 0, costUsd: 0 }, followUps: { count: 0, costUsd: 0 } };
  const totals: number[] = [];
  for (const run of runs) {
    const agents = store.listAgentRuns(run.id);
    if (agents.length) totals.push(agents.reduce((sum, a) => sum + (a.cost_usd ?? 0), 0));
    let built = false;
    if (agents.some((a) => a.role === "builder")) builder.first.count++;
    for (const agent of agents) {
      add(roles, agent);
      if (agent.role !== "builder") continue;
      if (built) {
        builder.followUps.count++;
        builder.followUps.costUsd += agent.cost_usd ?? 0;
      } else builder.first.costUsd += agent.cost_usd ?? 0;
      if (agent.status === "ok") built = true;
    }
  }
  return {
    ...(options.since ? { since: options.since } : {}),
    runs: runs.length,
    totalUsd: totals.reduce((a, b) => a + b, 0),
    medianRunUsd: median(totals),
    roles: [...roles.values()].sort((a, b) => b.costUsd - a.costUsd),
    builder,
  };
}

function add(roles: Map<string, RoleCost>, agent: AgentRun): void {
  const row = roles.get(agent.role) ?? { role: agent.role, agentRuns: 0, turns: 0, costUsd: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  row.agentRuns++;
  row.turns += agent.turns ?? 0;
  row.costUsd += agent.cost_usd ?? 0;
  row.cacheReadTokens += agent.cache_read_tokens ?? 0;
  row.cacheWriteTokens += agent.cache_write_tokens ?? 0;
  row.outputTokens += agent.output_tokens ?? 0;
  roles.set(agent.role, row);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
