import type { HealthReport } from "@factory/core";
import { describe, expect, it } from "vitest";
import { plain } from "../style.js";
import { formatHealth } from "./health.js";

const HOUR = 3_600_000;
const report: HealthReport = {
  runs: 6,
  merged: 3,
  ended: 1,
  firstPass: { count: 2, of: 4 },
  overrides: [{ gate: "merge", proceeded: 0, rejected: 0, escalated: 3, approved: 2 }],
  toMerge: { medianMs: 5 * HOUR, p25Ms: 0.75 * HOUR, p75Ms: 72 * HOUR },
  cost: { mergedUsd: 12, endedUsd: 1.5 },
  rework: { runs: 4, fixRounds: 6, resyncs: 1 },
};

describe("formatHealth", () => {
  it("shows the five numbers, and where a human overrode the agent", () => {
    expect(formatHealth(report, plain).split("\n")).toEqual([
      "Health of all runs",
      "  runs:                6 (3 merged, 1 ended without a merge, 2 going on)",
      "  first pass:          50% (2 of 4)",
      "  rework:              1.8 rounds a run (1.5 fixes, 0.3 re-syncs)",
      "  time to merge:       5.0 h median (half took 45 min to 3.0 days)",
      "  cost per merged PR:  $4.00",
      "  not merged:          $1.50 on 1 run",
      "",
      "Where you overrode the agent",
      "  gate   let through, you rejected  held, you let through",
      "  merge                          -           67% (2 of 3)",
    ]);
  });

  it("shows a dash for what can't be told yet, never NaN", () => {
    const young: HealthReport = { runs: 1, merged: 0, ended: 0, firstPass: { count: 0, of: 0 }, overrides: [], cost: { mergedUsd: 0, endedUsd: 0 }, rework: { runs: 0, fixRounds: 0, resyncs: 0 } };
    const text = formatHealth(young, plain);
    expect(text.match(/ -$/gm)).toHaveLength(5);
    expect(text).not.toMatch(/NaN|overrode/);
    expect(formatHealth({ ...young, runs: 0 }, plain)).toBe("No runs yet.");
    expect(formatHealth({ ...young, runs: 0, since: new Date(2026, 10, 1).toISOString() }, plain)).toBe("No runs since 2026-11-01 yet.");
  });
});
