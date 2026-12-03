import { describe, expect, it } from "vitest";
import type { CostReport } from "@factory/core";
import { CliError } from "../context.js";
import { plain } from "../style.js";
import { formatCost, parseSince } from "./cost.js";

const report: CostReport = {
  runs: 2,
  totalUsd: 10.25,
  medianRunUsd: 5.125,
  roles: [
    { role: "builder", agentRuns: 3, turns: 90, costUsd: 9.5, cacheReadTokens: 2_400_000, cacheWriteTokens: 310_000, outputTokens: 42_000 },
    { role: "triage", agentRuns: 2, turns: 6, costUsd: 0.75, cacheReadTokens: 1500, cacheWriteTokens: 200, outputTokens: 50 },
  ],
  builder: { first: { count: 2, costUsd: 2.5 }, followUps: { count: 1, costUsd: 7 } },
};

describe("formatCost", () => {
  it("shows the totals, each agent's cost per turn and cache use, and the builder's later rounds", () => {
    expect(formatCost(report, plain).split("\n")).toEqual([
      "Cost of all runs",
      "  runs:   2",
      "  total:  $10.25",
      "  median: $5.13 a run",
      "",
      "By agent",
      "  agent    runs  turns   cost  per turn  cache read  cache write  output",
      "  builder     3     90  $9.50     $0.11        2.4M       310.0k   42.0k",
      "  triage      2      6  $0.75     $0.13        1.5k          200      50",
      "",
      "Builder",
      "  first builds: 2 for $2.50 ($1.25 each)",
      "  later rounds: 1 for $7.00 ($7.00 each)",
    ]);
  });

  it("says when older agents count their cost only", () => {
    const old = { ...report, roles: [{ ...report.roles[1]!, turns: 0 }], builder: { first: { count: 0, costUsd: 0 }, followUps: { count: 0, costUsd: 0 } } };
    const text = formatCost(old, plain);
    expect(text).toContain("  triage     2      0  $0.75         -");
    expect(text).not.toContain("Builder");
    expect(text).toContain("show their cost only");
  });

  it("names the period when there were no runs in it", () => {
    const none = { ...report, runs: 0, roles: [] };
    expect(formatCost(none, plain)).toBe("No runs yet.");
    expect(formatCost({ ...none, since: "2026-11-01T00:00:00.000Z" }, plain)).toBe("No runs since 2026-11-01 yet.");
  });
});

describe("parseSince", () => {
  it("takes a date or a full time", () => {
    expect(parseSince("2026-11-01")).toBe("2026-11-01T00:00:00.000Z");
    expect(parseSince("2026-11-01T12:30:00Z")).toBe("2026-11-01T12:30:00.000Z");
  });

  it("refuses anything that is not a date", () => {
    for (const value of ["yesterday", "11/01/2026", "2026-13-45"]) expect(() => parseSince(value)).toThrow(CliError);
  });
});
