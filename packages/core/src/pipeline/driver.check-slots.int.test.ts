import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildStep, setup, TRIAGE } from "../../test/driver-setup.js";
import { approve, CODE_PASS, landOnMain, mergeConfig } from "../../test/merge-setup.js";
import { takeCheckSlot } from "../gate/slots.js";
import { waitingOn } from "../service/waiting.js";

describe("PipelineDriver check slots", () => {
  // One slot, whatever the machine running the tests overrides it to.
  const before = process.env.FACTORY_CHECK_SLOTS;
  beforeEach(() => {
    process.env.FACTORY_CHECK_SLOTS = "1";
  });
  afterEach(() => {
    if (before === undefined) delete process.env.FACTORY_CHECK_SLOTS;
    else process.env.FACTORY_CHECK_SLOTS = before;
  });

  it("makes the gate and the merge stage's gate after a re-sync wait for a check slot", async () => {
    const { driver, store, project, root, seen } = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS], { config: mergeConfig("merge: human") });
    const run = driver.startRun(12);

    // Another run on this machine holds the only slot when this one reaches the gate.
    let other = await takeCheckSlot();
    let driving = driver.drive(run.id);
    await expect.poll(() => waitingOn(store, project, store.getRun(run.id)!).checkSlot, { timeout: 60_000 }).toBeDefined();
    expect(store.getRun(run.id)!.state).toBe("gate");
    expect(seen.filter((e) => e.type === "gate:check")).toEqual([]);
    other.release();
    await driving;
    expect(waitingOn(store, project, store.getRun(run.id)!).checkSlot).toBeUndefined();

    // And again when the merge stage checks the branch with the latest main merged in.
    landOnMain(root, { "other.txt": "meanwhile\n" });
    approve(store, run.id);
    other = await takeCheckSlot();
    const checksBefore = seen.filter((e) => e.type === "gate:check").length;
    driving = driver.drive(run.id);
    await expect.poll(() => waitingOn(store, project, store.getRun(run.id)!).checkSlot, { timeout: 60_000 }).toBeDefined();
    expect(store.getRun(run.id)!.state).toBe("merge");
    expect(seen.filter((e) => e.type === "gate:check")).toHaveLength(checksBefore);
    other.release();
    expect(await driving).toEqual({ kind: "finished", state: "done" });
    expect(seen.filter((e) => e.type === "gate:wait")).toHaveLength(2);
  });
});
