import { describe, expect, it } from "vitest";
import { reviewsPass } from "../../../../packages/core/test/helpers.js";
import { BUILD, github, setup, TRIAGE } from "../../test/runs-setup.js";
import { CliError } from "../context.js";
import { runApprove, runCancel, runLogs, runPause, runStatus, runUnpause } from "./runs.js";
import { runShow } from "./show.js";

describe("pause / unpause", () => {
  it("pauses a run waiting at a gate, keeps it paused when approved, marks it in status and show, and continues it with `factory run`", async () => {
    const { run, queue, dir, deps, printed } = setup([{ output: TRIAGE }, BUILD, ...reviewsPass()], "triage: human");
    queue();
    await run();

    expect(runPause(dir, "12")).toMatch(/^Paused 12-[\w-]+; it still waits for you, and stays paused once you decide\. Continue it with `factory unpause 12-[\w-]+`\.$/);
    expect(runPause(dir, "12")).toMatch(/is already paused/);
    expect(runStatus(dir, {}, { github })).toMatch(/needs_human \(paused\)/);
    expect(runShow(dir, "12", undefined)).toMatch(/paused: {2}since \d{4}-/);

    // Approving is the human's decision at the gate, not an unpause: the run is not driven on.
    const approved = await runApprove(dir, "12", {}, deps);
    expect(approved).toMatch(/The run is paused, so it was not continued\. Continue it with `factory unpause 12-[\w-]+`, or here with `factory run 12`\./);
    expect(printed.some((l) => l.startsWith("[builder]"))).toBe(false);
    expect(runStatus(dir, {}, { github })).toMatch(/\bbuild \(paused\)/);

    // Running the issue by hand is the word to continue it.
    const message = await run();
    expect(printed.some((l) => /^Run 12-[\w-]+ was paused; continuing it\.$/.test(l))).toBe(true);
    expect(message).toMatch(/waiting at the review gate/);
    expect(runStatus(dir, {}, { github })).not.toContain("paused");
  });

  it("unpauses a run for the worker, says when it is not paused, and refuses to pause a finished run", async () => {
    const { run, queue, dir } = setup([{ output: TRIAGE }], "triage: human");
    queue();
    await run();
    await runApprove(dir, "12", { run: false });

    expect(runPause(dir, "12")).toMatch(/^Paused 12-[\w-]+ in build\. Its worktree, branch and PR are kept\./);
    // Following it ends: nothing moves a paused run.
    expect(await runLogs(dir, "12", { follow: true, intervalMs: 10 }, { print: () => undefined })).toMatch(/^Run 12-[\w-]+ is paused in build\.$/);
    expect(runUnpause(dir, "12")).toMatch(/^Unpaused 12-[\w-]+\. `factory work` or `factory serve` continues it from build, or `factory run 12` here\.$/);
    expect(runUnpause(dir, "12")).toMatch(/is not paused/);

    runCancel(dir, "12", {}, { github });
    expect(() => runPause(dir, "12")).toThrow(CliError);
    expect(() => runPause(dir, "12")).toThrow(/has ended \(it is cancelled\); there is nothing to pause/);
  });
});
