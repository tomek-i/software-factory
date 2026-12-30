import { describe, expect, it } from "vitest";
import type { GithubPort, LinkedIssue } from "@factory/core";
import { BUILD, fakeGh, github, setup, TRIAGE } from "../../test/runs-setup.js";
import { runRun, runStatus } from "./runs.js";

describe("factory run with an epic", () => {
  /** #20 is an epic of #12 and #13, and #13 is blocked by #12. */
  const epic: GithubPort = {
    ...github,
    hierarchy: (numbers) => new Map(numbers.map((n) => [n, n === 20 ? { subIssues: [12, 13].map((number) => ({ number, state: "open" as const })) } : { parent: 20, subIssues: [] }])),
    blockedBy: (numbers) => new Map(numbers.map((n): [number, LinkedIssue[]] => [n, n === 13 ? [{ number: 12, state: "open" }] : []])),
  };
  const run = fakeGh({ number: 20, title: "The epic", state: "OPEN", author: "alice" });

  it("runs the sub-issues nothing holds back, says why the others wait, and never runs the epic", async () => {
    const s = setup([{ output: TRIAGE }, BUILD], "triage: human");
    const message = await runRun(s.dir, ["20"], {}, { ...s.deps, github: epic, run });

    expect(s.printed.join("\n")).toContain("Tracking epic #20 The epic\n  queued its sub-issues #12, #13");
    expect(message).toContain("[#20] Run `factory run 20` again for the sub-issues that wait");
    expect(message).toMatch(/^\[#12\] /m);
    expect(message).toContain("[#13] Not started: waiting on #12");
    const db = s.db();
    expect(db.listRuns({ project_id: s.projectId }).map((r) => r.issue_number)).toEqual([12]);
    db.close();
    expect(runStatus(s.dir, {}, { github: epic, run })).toContain("Epics: #20 (tracking 2 sub-issues)");

    // Again: #12 has its run now, so nothing is left to start.
    const again = await runRun(s.dir, ["20"], {}, { ...s.deps, github: epic, run });
    expect(again).toContain("[#20] None of its sub-issues can start now.");
    expect(again).toContain("[#12] Not started: its run is needs_human already");
  });

  it("runs a sub-issue asked for by number too, whatever it waits on", async () => {
    const s = setup([{ output: TRIAGE }, { output: TRIAGE }], "triage: human");
    const message = await runRun(s.dir, ["20", "13"], {}, { ...s.deps, github: epic, run });
    expect(message).not.toContain("[#13] Not started");
    const db = s.db();
    expect(db.listRuns({ project_id: s.projectId }).map((r) => r.issue_number).sort()).toEqual([12, 13]);
    db.close();
  });
});
