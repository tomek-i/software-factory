import { describe, expect, it } from "vitest";
import { setup, TRIAGE } from "../../test/driver-setup.js";
import { loadConfig } from "../config/load.js";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import { reconcileRuns } from "./reconcile.js";
import { approveRun, cancelRun, driveIssue, rejectRun, type ServiceContext } from "./runs.js";

const HUMAN_TRIAGE = "version: 1\nchecks:\n  - name: feature\n    run: node check.js\ntrust:\n  authors: [alice]\ngates:\n  triage: human\n";
const LABELS_ON = `${HUMAN_TRIAGE}github:\n  status_labels: true\n  label_prefix: fx\n`;

const ALL = ["fx", "fx:in-progress", "fx:needs-info", "fx:needs-human", "fx:unsafe"];
const labelsFor = (status: string, unsafe = false) => {
  const add = ["fx", `fx:${status}`, ...(unsafe ? ["fx:unsafe"] : [])];
  return { number: 12, add, remove: ALL.filter((l) => !add.includes(l)) };
};

function context(config: string) {
  const s = setup([{ output: TRIAGE() }, { output: TRIAGE() }], { config });
  const ctx: ServiceContext = { store: s.store, project: s.project, config: loadConfig(s.root) };
  return { ...s, ctx };
}

async function drive(s: ReturnType<typeof context>, options: { unsafe?: boolean } = {}) {
  const seen: FactoryEvent[] = [];
  const events = new FactoryEvents();
  events.on((e) => seen.push(e));
  const driven = await driveIssue(s.ctx, 12, options, { owner: "test-labels", env: s.fake.env, github: s.github, events });
  return { ...driven, seen };
}

describe("status labels", () => {
  it("writes no label on any path while github.status_labels is off", async () => {
    const s = context(HUMAN_TRIAGE);
    const { run } = await drive(s);
    expect(run.state).toBe("needs_human");
    approveRun(s.ctx, run.id, { message: "go" }, { github: s.github });
    cancelRun(s.ctx, run.id, "changed my mind", { github: s.github });

    // A second run, waiting at the triage gate, then rejected; a third, finished by reconcile.
    const second = (await drive(s)).run;
    rejectRun(s.ctx, second.id, { message: "not now" }, { github: s.github });
    const third = s.store.createRun({ project_id: s.project.id, title: "t", issue_number: 12 });
    s.store.writeState(third.id, "review", { pr_number: 7 });
    s.pr.state = "closed";
    expect(reconcileRuns(s.store, s.project, s.ctx.config, { github: s.github })).toEqual([`${third.id}: PR #7 closed -> cancelled`]);

    expect(s.labelEdits).toEqual([]);
  });

  it("mirrors each move of a drive and of a human's action with the prefix from the config", async () => {
    const s = context(LABELS_ON);
    const { run } = await drive(s, { unsafe: true });

    expect(run).toMatchObject({ state: "needs_human", unsafe: true });
    expect(s.labelEdits[0]).toEqual(labelsFor("in-progress", true));
    expect(s.labelEdits.at(-1)).toEqual(labelsFor("needs-human", true));

    const approved = approveRun(s.ctx, run.id, { message: "go" }, { github: s.github });
    expect(approved.labelWarning).toBeUndefined();
    expect(s.labelEdits.at(-1)).toEqual(labelsFor("in-progress", true));

    cancelRun(s.ctx, run.id, "changed my mind", { github: s.github });
    expect(s.labelEdits.at(-1)).toEqual({ number: 12, add: [], remove: ALL });
  });

  it("removes the labels of a run reconcile finished", () => {
    const s = context(LABELS_ON);
    const run = s.store.createRun({ project_id: s.project.id, title: "t", issue_number: 12 });
    s.store.writeState(run.id, "review", { pr_number: 7 });
    s.pr.state = "merged";
    s.pr.mergeCommit = "c".repeat(40);

    reconcileRuns(s.store, s.project, s.ctx.config, { github: s.github });

    expect(s.store.getRun(run.id)!.state).toBe("done");
    expect(s.labelEdits).toEqual([{ number: 12, add: [], remove: ALL }]);
  });

  it("only warns when a label cannot be set: the drive and the actions go on as without labels", async () => {
    const s = context(LABELS_ON);
    s.labelError.message = "gh issue edit failed: 'fx:needs-human' not found\nmore";

    const { run, outcome, seen } = await drive(s);

    expect(outcome).toMatchObject({ kind: "parked", state: "needs_human" });
    expect(run).toMatchObject({ state: "needs_human", waiting_gate: "triage" });
    const warnings = seen.filter((e) => e.type === "info" && e.message.startsWith("status labels of issue #12 not set: gh issue edit failed"));
    expect(warnings.length).toBeGreaterThan(1);

    const approved = approveRun(s.ctx, run.id, { message: "go" }, { github: s.github });
    expect(approved.run.state).toBe("build");
    expect(approved.labelWarning).toBe("status labels of issue #12 not set: gh issue edit failed: 'fx:needs-human' not found");

    const cancelled = cancelRun(s.ctx, run.id, "changed my mind", { github: s.github });
    expect(cancelled.run.state).toBe("cancelled");
    expect(cancelled.labelWarning).toMatch(/^status labels of issue #12 not set/);

    const other = s.store.createRun({ project_id: s.project.id, title: "t", issue_number: 12 });
    s.store.writeState(other.id, "review", { pr_number: 7 });
    s.pr.state = "closed";
    expect(reconcileRuns(s.store, s.project, s.ctx.config, { github: s.github })).toEqual([
      `${other.id}: PR #7 closed -> cancelled`,
      "warning: status labels of issue #12 not set: gh issue edit failed: 'fx:needs-human' not found",
    ]);
    expect(s.labelEdits).toEqual([]);
  });
});
