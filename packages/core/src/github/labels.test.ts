import { describe, expect, it } from "vitest";
import { factoryConfigSchema, RUN_STATES, STAGES, TERMINAL_STATES, type RunState } from "@factory/shared";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import { Store } from "../store/store.js";
import { applyStatusLabels, factoryLabels, statusLabels, watchForStatusLabels } from "./labels.js";

const ALL = ["fx", "fx:in-progress", "fx:needs-info", "fx:needs-human", "fx:unsafe"];
const ON = factoryConfigSchema.parse({ version: 1, github: { status_labels: true, label_prefix: "fx" } });
const OFF = factoryConfigSchema.parse({ version: 1, github: { label_prefix: "fx" } });

function expected(state: RunState, unsafe: boolean): string[] {
  if ((TERMINAL_STATES as readonly string[]).includes(state)) return [];
  const status = state === "needs_info" ? "fx:needs-info" : state === "needs_human" ? "fx:needs-human" : "fx:in-progress";
  return ["fx", status, ...(unsafe ? ["fx:unsafe"] : [])];
}

describe("statusLabels", () => {
  it.each(RUN_STATES.flatMap((state) => [[state, false] as const, [state, true] as const]))("%s (unsafe: %s)", (state, unsafe) => {
    const { add, remove } = statusLabels(state, unsafe, "fx");
    expect(add).toEqual(expected(state, unsafe));
    // Every factory label is either put on or taken off, and nothing else is named.
    expect([...add, ...remove].sort()).toEqual([...ALL].sort());
    expect(factoryLabels("fx").map((l) => l.name).sort()).toEqual([...ALL].sort());
  });

  it("puts every working stage in progress", () => {
    for (const stage of STAGES) expect(statusLabels(stage, false, "factory").add).toEqual(["factory", "factory:in-progress"]);
  });
});

function runIn(state: RunState, issue: number | null = 4) {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "demo", repo_path: "/repo", github_repo: "o/r" });
  const run = store.createRun({ project_id: project.id, title: "t", issue_number: issue });
  store.writeState(run.id, state);
  return { store, run: store.getRun(run.id)! };
}

describe("applyStatusLabels", () => {
  it("asks GitHub nothing when the setting is off or the run has no issue", () => {
    const github = () => {
      throw new Error("GitHub was asked");
    };
    expect(applyStatusLabels(github, OFF, runIn("build").run)).toBeUndefined();
    expect(applyStatusLabels(github, ON, runIn("build", null).run)).toBeUndefined();
  });

  it("sets the labels of the run's state, and turns a failure into a warning", () => {
    const edits: unknown[] = [];
    expect(applyStatusLabels(() => ({ setIssueLabels: (n, l) => void edits.push({ n, ...l }) }), ON, runIn("needs_info").run)).toBeUndefined();
    expect(edits).toEqual([{ n: 4, add: ["fx", "fx:needs-info"], remove: ["fx:in-progress", "fx:needs-human", "fx:unsafe"] }]);

    const failing = () => ({
      setIssueLabels: () => {
        throw new Error("not logged in\ndetail");
      },
    });
    expect(applyStatusLabels(failing, ON, runIn("build").run)).toBe("status labels of issue #4 not set: not logged in");
  });
});

describe("watchForStatusLabels", () => {
  it("labels each move, reports a failure as an info event, and stops when told", () => {
    const { store, run } = runIn("triage");
    const events = new FactoryEvents();
    const seen: FactoryEvent[] = [];
    events.on((e) => seen.push(e));
    let fail = false;
    const edits: string[][] = [];
    const github = () => ({
      setIssueLabels: (_n: number, l: { add: string[] }) => {
        if (fail) throw new Error("offline");
        edits.push(l.add);
      },
    });
    const stop = watchForStatusLabels(store, github, ON, events);

    store.writeState(run.id, "needs_human");
    events.emit({ type: "run:state", runId: run.id, from: "triage", to: "needs_human", reason: "gate" });
    events.emit({ type: "run:state", runId: run.id, from: "needs_human", to: "needs_human", reason: "same" });
    expect(edits).toEqual([["fx", "fx:needs-human"]]);

    fail = true;
    expect(() => events.emit({ type: "run:state", runId: run.id, from: "triage", to: "needs_human", reason: "gate" })).not.toThrow();
    expect(seen.at(-1)).toEqual({ type: "info", runId: run.id, message: "status labels of issue #4 not set: offline" });

    stop();
    fail = false;
    events.emit({ type: "run:state", runId: run.id, from: "triage", to: "needs_human", reason: "gate" });
    expect(edits).toHaveLength(1);
  });

  it("does not listen while the setting is off", () => {
    const { store, run } = runIn("triage");
    const events = new FactoryEvents();
    watchForStatusLabels(store, () => {
      throw new Error("GitHub was asked");
    }, OFF, events);
    expect(() => events.emit({ type: "run:state", runId: run.id, from: "intake", to: "triage", reason: "x" })).not.toThrow();
  });
});
