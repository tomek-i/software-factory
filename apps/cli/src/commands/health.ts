import { healthReport, type CommandRunner, type HealthReport } from "@factory/core";
import { withProject } from "../context.js";
import { plain, type Style } from "../style.js";
import { localDate, parseSince, usd } from "./cost.js";
import { columns } from "./show.js";

/** "45 min", "3.5 h" or "2.1 days". */
function duration(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes < 90) return `${Math.round(minutes)} min`;
  const hours = minutes / 60;
  return hours < 48 ? `${hours.toFixed(1)} h` : `${(hours / 24).toFixed(1)} days`;
}

const share = (count: number, of: number) => (of ? `${Math.round((count / of) * 100)}% (${count} of ${of})` : "-");

export function formatHealth(report: HealthReport, style: Style): string {
  const scope = report.since ? `runs since ${localDate(report.since)}` : "all runs";
  if (!report.runs) return `No ${report.since ? scope : "runs"} yet.`;
  const { merged, ended, firstPass, toMerge, cost, rework } = report;
  const perRun = (n: number) => (n / rework.runs).toFixed(1);
  const lines = [
    style.title(`Health of ${scope}`),
    `  runs:                ${report.runs} (${merged} merged, ${ended} ended without a merge, ${report.runs - merged - ended} going on)`,
    `  first pass:          ${share(firstPass.count, firstPass.of)}`,
    `  rework:              ${rework.runs ? `${perRun(rework.fixRounds + rework.resyncs)} rounds a run (${perRun(rework.fixRounds)} fixes, ${perRun(rework.resyncs)} re-syncs)` : "-"}`,
    `  time to merge:       ${toMerge ? `${duration(toMerge.medianMs)} median (half took ${duration(toMerge.p25Ms)} to ${duration(toMerge.p75Ms)})` : "-"}`,
    `  cost per merged PR:  ${merged ? usd(cost.mergedUsd / merged) : "-"}`,
    `  not merged:          ${ended ? `${usd(cost.endedUsd)} on ${ended} run${ended === 1 ? "" : "s"}` : "-"}`,
  ];
  if (report.overrides.length) {
    const rows = report.overrides.map((o) => [o.gate, o.gate === "merge" ? share(o.rejected, o.proceeded) : "-", share(o.approved, o.escalated)]);
    const [header, ...body] = columns(["gate", "let through, you rejected", "held, you let through"], rows, 1);
    lines.push("", style.title("Where you overrode the agent"), `  ${style.detail(header!)}`, ...body.map((l) => `  ${l}`));
  }
  return lines.join("\n");
}

/** `factory health [--since <date>]`: whether this project's runs succeed. Read-only. */
export function runHealth(cwd: string, options: { since?: string } = {}, deps: { run?: CommandRunner; style?: Style } = {}): string {
  const since = options.since === undefined ? undefined : parseSince(options.since);
  return withProject(cwd, ({ store, project }) => formatHealth(healthReport(store, project, { since }), deps.style ?? plain), deps.run);
}
