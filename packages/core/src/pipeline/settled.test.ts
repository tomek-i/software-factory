import { describe, expect, it } from "vitest";
import { factoryConfigSchema } from "@factory/shared";
import { Store, type RunEvent } from "../store/store.js";
import { acceptedSection, isAccepted, acceptProblem, type Settled } from "./settled.js";
import { RunMachine } from "./transitions.js";

const check = { name: "e2e", bucket: "fail" as const };
const accept: Settled = { loop: "merge", decision: "ACCEPT", reason: "It fails on main too, says @bob.", accepted: [check], commit: "abc" };
const event = (to_state: string, settled?: Settled) => ({ to_state, data: settled ? { settled } : null }) as unknown as RunEvent;

describe("what the settler accepted", () => {
  it("holds for that commit only, and until the builder changes something", () => {
    expect(isAccepted([event("merge", accept)], "abc", check)).toBe(true);
    expect(isAccepted([event("merge", accept)], "def", check)).toBe(false);
    expect(isAccepted([event("merge", accept)], "abc", { name: "e2e", link: "https://x/run/2" })).toBe(false);
    expect(isAccepted([event("merge", accept), event("build")], "abc", check)).toBe(false);
    expect(acceptedSection([event("merge", accept), event("build")])).toBeUndefined();
    expect(acceptedSection([event("merge", accept)])).toContain("- Check e2e failed: It fails on main too, says `@bob`.");
  });

  it("is refused when nothing says what is open, or the alerts can't be read", () => {
    expect(acceptProblem("merge", { conflicts: ["a.ts"] }, () => 0)).toMatch(/default branch/);
    const open = { openFeedback: { threads: [], checks: [check] } };
    expect(acceptProblem("merge", open, () => 0)).toBeUndefined();
    expect(
      acceptProblem("merge", open, () => {
        throw new Error("no access");
      }),
    ).toMatch(/could not be read \(no access\)/);
  });
});

describe("RunMachine.settle", () => {
  const setup = (state: "gate" | "merge") => {
    const store = new Store(":memory:");
    const project = store.upsertProject({ name: "p", repo_path: "C:/p" });
    const run = store.createRun({ project_id: project.id, title: "t" });
    store.writeState(run.id, state);
    return { store, id: run.id, machine: new RunMachine(store, factoryConfigSchema.parse({ version: 1 })) };
  };
  const back: Settled = { loop: "gate", decision: "SEND_BACK", to: "refine", reason: "r", instructions: "i" };

  it("goes back to the spec only, never on, and never twice more than allowed", () => {
    const { store, id, machine } = setup("gate");
    for (const to of ["review", "merge", "done", "build", "gate"] as const) expect(() => machine.settle(id, to, back, { reason: "x" }), to).toThrow(/cannot move a run/);
    expect(() => machine.settle(id, "gate", { ...accept, loop: "gate" }, { reason: "x" })).toThrow(/cannot move a run/);
    expect(() => machine.settle(id, "refine", { ...back, loop: "review" }, { reason: "x" })).toThrow(/is not what stopped/);
    for (let i = 0; i < 2; i++) {
      expect(machine.settle(id, "refine", back, { reason: "x" }).state).toBe("refine");
      store.writeState(id, "gate");
    }
    expect(() => machine.settle(id, "refine", back, { reason: "x" })).toThrow(/already had its 2 rounds on the gate loop/);
  });

  it("stays in the merge stage for an acceptance", () => {
    const { id, machine } = setup("merge");
    expect(machine.settle(id, "merge", accept, { reason: "x" }).state).toBe("merge");
  });
});
