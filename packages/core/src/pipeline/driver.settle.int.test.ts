import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildStep, READY, review, sameFailure, setup, TRIAGE } from "../../test/driver-setup.js";
import type { FakeStep } from "../../test/helpers.js";
import { CODE_PASS, mergeConfig, moves } from "../../test/merge-setup.js";
import type { PullRequestCheck } from "../github/port.js";
import { runOverview } from "../service/show.js";
import { waitingOn } from "../service/waiting.js";
import { runDirOf } from "./driver.js";
import { settledOf } from "./settled.js";

const config = (loops: string, extra = "", gates = "merge: always\nreview: auto") => mergeConfig(gates, `loops:\n  settle: true\n${loops}${extra}`);
const ONE_BUILD = "  max_build_iterations: 1\n";

const settler = (decision: string, { to = "", instructions = "Write fixed into feature.txt, nothing else.", reason = "The builder misread the check." } = {}): FakeStep => ({
  role: "settler",
  output: `DECISION: ${decision}\n${to ? `TO: ${to}\n` : ""}\n## Summary\n- looked\n\n${instructions ? `## Instructions\n${instructions}\n\n` : ""}## Reason\n${reason}\n`,
});
const HAND = settler("HAND_TO_PERSON", { instructions: "" });
const CONFIRMED: FakeStep = { role: "verifier", output: review("CONFIRMED", "major") };
const refined = `STATUS: REFINED\n\n## Summary\n- clearer\n\n## Acceptance criteria\n- [ ] feature.txt says fixed\n\n## Scope\n- add feature.txt\n\n## Out of scope\n- anything else\n\n## Open questions\nNone.\n`;
const settledEvents = (store: ReturnType<typeof setup>["store"], id: string) => store.listEvents(id).flatMap((e) => settledOf(e) ?? []);
const roles = (fake: ReturnType<typeof setup>["fake"]) => fake.calls().map((c) => c.role);

describe("PipelineDriver: the settler", () => {
  it("is not asked unless loops.settle is on", async () => {
    const { driver, fake } = setup([{ output: TRIAGE() }, buildStep("broken")], { config: mergeConfig("merge: always", `loops:\n${ONE_BUILD}`) });
    expect(await driver.drive(driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringMatching(/cap reached \(1\)$/) });
    expect(roles(fake)).not.toContain("settler");
  });

  it("grants another round past the cap, with instructions for the builder", async () => {
    const { driver, store, project, fake, root } = setup([{ output: TRIAGE() }, buildStep("broken"), settler("ANOTHER_ROUND"), buildStep("fixed"), CODE_PASS], { config: config(ONE_BUILD) });
    const run = driver.startRun(12);

    expect(await driver.drive(run.id)).toEqual({ kind: "finished", state: "done" });
    const back = store.listEvents(run.id).find((e) => e.from_state === "gate" && e.to_state === "build")!;
    expect(back.reason).toMatch(/^settled by the agent: another round · The builder misread the check\. \(/);
    expect(settledOf(back)).toEqual({ loop: "gate", decision: "ANOTHER_ROUND", reason: "The builder misread the check.", instructions: "Write fixed into feature.txt, nothing else." });
    // The counter still goes up: the round counts like any other.
    expect(store.getRun(run.id)!.build_iterations).toBe(1);
    const builders = fake.calls().filter((c) => c.role === "builder");
    expect(builders[0]!.stdin).not.toContain("an agent looked into why");
    expect(builders[1]!.stdin).toMatch(/an agent looked into why and suggests, for this round:\s+Write fixed into feature\.txt, nothing else\./);
    const asked = fake.calls().find((c) => c.role === "settler")!;
    expect(asked.stdin).toContain("round-1/checks.md");
    expect(asked.stdin).toContain("cap reached (1)");
    expect(existsSync(join(runDirOf(root, run.id), "round-1", "settle.md"))).toBe(true);
    const overview = runOverview(store, project, run.id);
    expect(overview.settled).toEqual(["settled by the agent: another round · The builder misread the check."]);
    expect(overview.sections).toContainEqual(expect.objectContaining({ path: "round-1/settle.md", value: "ANOTHER_ROUND" }));
  });

  it("is asked about a stall too, and hands the run over after two rounds on the same loop", async () => {
    const { driver, store, project, fake } = setup(
      [{ output: TRIAGE() }, sameFailure(1), sameFailure(2), settler("ANOTHER_ROUND"), sameFailure(3), settler("ANOTHER_ROUND"), sameFailure(4)],
      { config: config("  max_build_iterations: 9\n") },
    );
    const run = driver.startRun(12);

    expect(await driver.drive(run.id)).toMatchObject({ kind: "parked", reason: expect.stringMatching(/^stalled: .*; the settler already had its 2 rounds on this loop$/) });
    expect(roles(fake).filter((r) => r === "settler")).toHaveLength(2);
    expect(waitingOn(store, project, store.getRun(run.id)!)).toMatchObject({ failure: { kind: "quality_gate" }, settler: { outcome: "out_of_rounds" } });
  });

  it("sends the run back to the spec, which gets the instructions", async () => {
    const { driver, store, fake } = setup(
      [
        { output: TRIAGE() },
        buildStep("broken"),
        settler("SEND_BACK", { to: "refine", instructions: "The spec must name the word fixed." }),
        // A refine turn that dies must not lose what the settler said.
        { role: "refine", stream: "error_max_turns", exitCode: 1 },
        { role: "refine", output: refined },
        { ...buildStep("fixed"), role: "builder" },
        CODE_PASS,
        { role: "reviewer-acceptance", output: 'VERDICT: PASS\n\n## Summary\n- met\n\n## Findings\nNone.\n\n## Criteria\n```json\n[{ "id": "AC-1", "status": "MET", "evidence": "check.js:3 reads feature.txt" }]\n```\n' },
      ],
      { config: config(ONE_BUILD) },
    );
    const run = driver.startRun(12);
    expect(await driver.drive(run.id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("refine agent failed") });
    driver["ctx"].machine.resume(run.id, "refine", { comment: "try again" });
    expect(await driver.drive(run.id)).toEqual({ kind: "finished", state: "done" });

    expect(moves(store, run.id)).toContain("gate>refine");
    expect(settledEvents(store, run.id)).toMatchObject([{ decision: "SEND_BACK", to: "refine" }]);
    const said = (role: string) => fake.calls().filter((c) => c.role === role).map((c) => c.stdin.includes("The spec must name the word fixed."));
    expect(said("refine")).toEqual([true, true]);
    // The spec has it now; the builder gets the spec, not a note meant for refine.
    expect(said("builder")).toEqual([false, false]);
  });

  it("hands the run to a person with its reason", async () => {
    const { driver, store, project } = setup([{ output: TRIAGE() }, buildStep("broken"), HAND], { config: config(ONE_BUILD) });
    const run = driver.startRun(12);

    expect(await driver.drive(run.id)).toMatchObject({ kind: "parked", reason: expect.stringMatching(/cap reached \(1\); the settler handed it to you: The builder misread the check\.$/) });
    const waiting = waitingOn(store, project, store.getRun(run.id)!);
    expect(waiting.settler).toEqual({ outcome: "handed_over", reason: "The builder misread the check." });
    expect(waiting.capReached).toMatch(/cap reached \(1\)$/);
  });

  it("hands the run over when its answer is malformed twice", async () => {
    const bad = settler("SEND_BACK", { to: "review" });
    const { driver, store, project } = setup([{ output: TRIAGE() }, buildStep("broken"), bad, bad], { config: config(ONE_BUILD) });
    const run = driver.startRun(12);

    expect(await driver.drive(run.id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("the settler did not decide: ") });
    expect(store.getRun(run.id)!.state).toBe("needs_human");
    expect(waitingOn(store, project, store.getRun(run.id)!).settler).toMatchObject({ outcome: "failed", reason: expect.stringContaining("TO") });
  });

  it("may not accept a failed quality gate or a confirmed finding", async () => {
    const gate = setup([{ output: TRIAGE() }, buildStep("broken"), settler("ACCEPT")], { config: config(ONE_BUILD) });
    expect(await gate.driver.drive(gate.driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("which it may not: the quality gate failed") });

    const found = setup(
      [
        { output: TRIAGE() },
        buildStep("fixed"),
        { role: "reviewer-code", output: review("CHANGES", "major") },
        CONFIRMED,
        settler("ACCEPT"),
      ],
      { config: config("  max_review_rounds: 1\n") },
    );
    const run = found.driver.startRun(12);
    expect(await found.driver.drive(run.id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("which it may not: the verifier confirmed blocking findings") });
    expect(waitingOn(found.store, found.project, found.store.getRun(run.id)!).settler).toMatchObject({ outcome: "refused" });
    expect(found.merges).toEqual([]);
  });

  const E2E: PullRequestCheck = { name: "e2e", bucket: "fail", summary: "runner @lost" };
  const FEEDBACK = config("  max_resyncs: 1\n", "merge:\n  open_feedback: fix\n");

  it("accepts failed checks nobody requires, merges, and says so in the PR", async () => {
    const accept = settler("ACCEPT", { instructions: "", reason: "The runner was lost; it fails on main too." });
    const { driver, store, pr, merges, edits } = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS, accept], { config: FEEDBACK });
    pr.allChecks = [[E2E]];
    const run = driver.startRun(12);

    expect(await driver.drive(run.id)).toEqual({ kind: "finished", state: "done" });
    expect(merges).toHaveLength(1);
    expect(moves(store, run.id)).toContain("merge>merge");
    expect(settledEvents(store, run.id)).toEqual([
      { loop: "merge", decision: "ACCEPT", reason: "The runner was lost; it fails on main too.", accepted: [expect.objectContaining({ name: "e2e" })], commit: merges[0]!.head },
    ]);
    const body = edits.at(-1)!.body;
    expect(body).toContain("## Accepted as it stands");
    expect(body).toContain("The runner was lost; it fails on main too.");
    expect(body).not.toMatch(/(?<!`)@lost/);
  });

  it("does not let an acceptance cover a check that fails later", async () => {
    const { driver, pr, merges } = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS, settler("ACCEPT"), HAND], { config: FEEDBACK });
    pr.allChecks = [[E2E], [E2E, { name: "docs", bucket: "fail" }]];
    expect(await driver.drive(driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("the settler handed it to you") });
    expect(merges).toEqual([]);
  });

  it("may not accept while a code scanning alert or a review thread is open", async () => {
    const alerts = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS, settler("ACCEPT")], { config: FEEDBACK });
    alerts.pr.allChecks = [[E2E]];
    alerts.pr.alerts = [{ number: 1 } as never];
    expect(await alerts.driver.drive(alerts.driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("code scanning alerts are open on the PR") });
    expect(alerts.merges).toEqual([]);

    const threads = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS, settler("ACCEPT")], { config: FEEDBACK });
    threads.pr.threads = [[{ id: "T1", author: "alice", own: false, path: "feature.txt", line: 1, body: "Rename it.", url: "https://github.com/o/r/pull/7#x", outdated: false, replies: [] }]];
    expect(await threads.driver.drive(threads.driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("review threads are open") });
    expect(threads.merges).toEqual([]);
  });

  it("is skipped where a person decides anyway: an untrusted author, a hard rule, a gate set to human", async () => {
    const hard: FakeStep = { ...buildStep("broken"), files: { "feature.txt": "broken\n", "infra/main.tf": "x\n" }, output: READY };
    const cases = [
      setup([{ output: TRIAGE() }, hard], { config: config(ONE_BUILD, "hard_rules:\n  paths: [infra/**]\n") }),
      setup(
        [{ output: TRIAGE() }, buildStep("fixed"), { role: "reviewer-code", output: review("CHANGES", "major") }, CONFIRMED],
        { config: config("  max_review_rounds: 1\n", "", "merge: always\nreview: human") },
      ),
    ];
    for (const { driver, fake } of cases) {
      expect(await driver.drive(driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("cap reached (1)") });
      expect(roles(fake)).not.toContain("settler");
    }

    const stranger = setup([{ output: TRIAGE() }, buildStep("broken")], { config: config(ONE_BUILD), author: "mallory" });
    const run = stranger.driver.startRun(12);
    await stranger.driver.drive(run.id);
    stranger.driver["ctx"].machine.resume(run.id, "build", { comment: "go" });
    expect(await stranger.driver.drive(run.id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("cap reached (1)") });
    expect(roles(stranger.fake)).not.toContain("settler");
  });

  it("drops an acceptance when the check fails again or an alert is opened before the merge", async () => {
    const again = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS, settler("ACCEPT"), HAND], { config: FEEDBACK });
    again.pr.allChecks = [[{ ...E2E, link: "https://x/1" }], [{ ...E2E, link: "https://x/2" }]];
    expect(await again.driver.drive(again.driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("the settler handed it to you") });
    expect(again.merges).toEqual([]);

    const alert = setup([{ output: TRIAGE() }, buildStep("fixed"), CODE_PASS, settler("ACCEPT"), HAND], { config: FEEDBACK });
    alert.pr.allChecks = [[E2E]];
    let looks = 0;
    alert.github.codeScanningAlerts = () => (looks++ ? [{ number: 1 } as never] : []);
    expect(await alert.driver.drive(alert.driver.startRun(12).id)).toMatchObject({ kind: "parked", reason: expect.stringContaining("the settler handed it to you") });
    expect(alert.merges).toEqual([]);
  });

  it("does not end a run that has a PR when the critic rejects the spec it was sent back for", async () => {
    const { driver, comments } = setup(
      [{ output: TRIAGE() }, { role: "critic", output: "VERDICT: ACCEPT\n\n## Summary\n- holds\n" }, buildStep("broken"), settler("SEND_BACK", { to: "refine" }), { role: "refine", output: refined }, { role: "critic", output: "VERDICT: REJECT\n\n## Summary\n- no\n\n## Problems\n- cannot work\n" }],
      { config: config(ONE_BUILD, "", "merge: always\nreview: auto\ncritic: auto")},
    );
    const run = driver.startRun(12);
    expect(await driver.drive(run.id)).toMatchObject({ kind: "parked", state: "needs_human", reason: "the spec critic rejected the issue, which already has PR #7: cannot work" });
    expect(comments.some((c) => c.body.includes("will not work on this issue"))).toBe(false);
  });

  it("does nothing more when the run was cancelled while it ran", async () => {
    const { driver, store, seen } = setup([{ output: TRIAGE() }, buildStep("broken"), { ...settler("ANOTHER_ROUND"), sleepMs: 3000 }], { config: config(ONE_BUILD) });
    const run = driver.startRun(12);
    const driving = driver.drive(run.id);
    while (!store.listAgentRuns(run.id).some((a) => a.role === "settler")) await new Promise((r) => setTimeout(r, 30));
    driver["ctx"].machine.cancel(run.id, "enough");
    expect(await driving).toEqual({ kind: "finished", state: "cancelled" });
    expect(settledEvents(store, run.id)).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    expect(readFileSync(join(runDirOf(driver["ctx"].deps.project.repo_path, run.id), "round-1", "checks.md"), "utf8")).toContain("GATE: FAIL");
  });
});
