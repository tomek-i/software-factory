import { costReport, type CommandRunner, type CostReport } from "@factory/core";
import { CliError, withProject } from "../context.js";
import { plain, type Style } from "../style.js";
import { columns, tokens } from "./show.js";

export const usd = (n: number) => `$${n.toFixed(2)}`;

export const localDate = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** `--since` as an ISO time: the start of that day (`2026-11-01`) where the user is. */
export function parseSince(value: string): string {
  const [, y, m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) ?? [];
  const day = new Date(Number(y), Number(m) - 1, Number(d));
  // Date rolls an impossible day over (2026-02-30 is March 2), so it must come back as given.
  if (!y || day.getFullYear() !== Number(y) || day.getMonth() !== Number(m) - 1 || day.getDate() !== Number(d)) {
    throw new CliError(`"${value}" is not a date; use e.g. 2026-11-01.`);
  }
  return day.toISOString();
}

export function formatCost(report: CostReport, style: Style): string {
  const scope = report.since ? `runs since ${localDate(report.since)}` : "all runs";
  if (!report.runs) return `No ${report.since ? scope : "runs"} yet.`;
  const lines = [
    style.title(`Cost of ${scope}`),
    `  runs:   ${report.runs}`,
    `  total:  ${usd(report.totalUsd)}`,
    `  median: ${usd(report.medianRunUsd)} a run`,
    "",
    style.title("By agent"),
  ];
  const rows = report.roles.map((r) => [
    r.role,
    String(r.agentRuns),
    String(r.turns),
    usd(r.costUsd),
    r.turns ? usd(r.costUsd / r.turns) : "-",
    tokens(r.cacheReadTokens),
    tokens(r.cacheWriteTokens),
    tokens(r.outputTokens),
  ]);
  const [header, ...body] = columns(["agent", "runs", "turns", "cost", "per turn", "cache read", "cache write", "output"], rows, 1);
  lines.push(`  ${style.detail(header!)}`, ...body.map((l) => `  ${l}`));
  const { first, followUps } = report.builder;
  if (first.count) {
    const each = (b: { count: number; costUsd: number }) => `${b.count} for ${usd(b.costUsd)} (${usd(b.count ? b.costUsd / b.count : 0)} each)`;
    lines.push("", style.title("Builder"), `  first builds: ${each(first)}`, `  later rounds: ${each(followUps)}`);
  }
  // Turns and cache use are recorded since this version; older agent runs count their cost only.
  if (report.roles.some((r) => r.agentRuns && !r.turns)) lines.push("", style.hint("Agents from before turns and cache use were recorded show their cost only."));
  return lines.join("\n");
}

/** `factory cost [--since <date>]`: where this project's agent spend went. Read-only. */
export function runCostReport(cwd: string, options: { since?: string } = {}, deps: { run?: CommandRunner; style?: Style } = {}): string {
  const since = options.since === undefined ? undefined : parseSince(options.since);
  return withProject(cwd, ({ store, project }) => formatCost(costReport(store, project, { since }), deps.style ?? plain), deps.run);
}
