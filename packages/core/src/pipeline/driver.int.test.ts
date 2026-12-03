import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseVerdict, type Finding, type ParsedVerdict } from "@factory/shared";
import { buildStep, FAKE_AWS_KEY, READY, setup, TRIAGE } from "../../test/driver-setup.js";
import { git, reviewsPass, type FakeStep } from "../../test/helpers.js";
import { blockingFindings, diffLines, prBody, refutedFindings, reviewNotes, runDirOf, verifyProblems, type BlockingFinding, type LensReview } from "./driver.js";

describe("PipelineDriver", () => {
  it("approves, builds, fails the gate, fixes it, passes and parks at review", async () => {
    const { driver, store, fake, root, seen, prs } = setup([
      { output: TRIAGE() },
      buildStep("broken"),
      // The second round needs no TITLE: the PR the first one opened keeps its title.
      buildStep("fixed", READY.replace(/TITLE: .*\n/, "")),
      ...reviewsPass(),
    ]);
    const run = driver.startRun(12);

    const outcome = await driver.drive(run.id);

    expect(outcome).toMatchObject({ kind: "parked", state: "needs_human" });
    const done = store.getRun(run.id)!;
    expect(done).toMatchObject({ waiting_gate: "review", build_iterations: 1, pr_number: 7, branch: "factory/12-add-the-feature" });
    expect(done.lease_owner).toBeNull();
    expect(done.port_base).toBe(4700);

    const moves = store.listEvents(run.id).map((e) => `${e.from_state ?? "-"}>${e.to_state}`);
    expect(moves).toEqual(["->intake", "intake>triage", "triage>build", "build>gate", "gate>build", "build>gate", "gate>review", "review>needs_human"]);

    const dir = runDirOf(root, run.id);
    const head = git(done.worktree_path!, "rev-parse", "HEAD");
    expect(parseVerdict("checks", readFileSync(join(dir, "round-1", "checks.md"), "utf8")).header.GATE).toBe("FAIL");
    expect(parseVerdict("checks", readFileSync(join(dir, "round-2", "checks.md"), "utf8")).header).toEqual({ GATE: "PASS", COMMIT: head });
    expect(existsSync(join(dir, "issue.md"))).toBe(true);

    const calls = fake.calls();
    expect(calls.slice(0, 3).map((c) => c.role)).toEqual(["triage", "builder", "builder"]);
    // The three default lenses review the gated commit in the worktree, each into its own file.
    const reviewers = calls.slice(3);
    expect(reviewers.map((c) => c.role).sort()).toEqual(["reviewer-code", "reviewer-docs", "reviewer-security"]);
    for (const reviewer of reviewers) {
      expect(reviewer.cwd.replace(/\\/g, "/")).toBe(done.worktree_path!.replace(/\\/g, "/"));
      expect(reviewer.stdin).toContain(`Commit under review: \`${head}\``);
      expect(reviewer.stdin).toContain(join(dir, "round-2", "change.diff"));
      expect(existsSync(join(dir, "round-2", `${reviewer.role!.replace("reviewer-", "review-")}.md`))).toBe(true);
    }
    // Each agent is offered only the tools its profile allows, and no skills.
    const toolsOf = (argv: string[]) => argv[argv.indexOf("--tools") + 1];
    expect(toolsOf(calls[0]!.argv)).toBe("Read,Grep,Glob,Edit,Write");
    expect(toolsOf(calls[1]!.argv)).toBe("Read,Grep,Glob,Edit,Write,Bash,TodoWrite");
    for (const reviewer of reviewers) expect(toolsOf(reviewer.argv)).toBe("Read,Grep,Glob,Edit,Write");
    for (const call of calls) expect(call.argv).toContain("--disable-slash-commands");
    expect(calls[0]!.cwd.replace(/\\/g, "/")).toBe(root.replace(/\\/g, "/"));
    expect(calls[1]!.stdin).toContain("## Triage result");
    expect(calls[2]!.stdin).toContain("The quality gate failed in round 1");
    expect(calls[2]!.stdin).toContain("feature.txt is not fixed yet");
    // The fix round starts a fresh session with the whole task again, plus a handoff the engine wrote.
    const sessionOf = (argv: string[]) => argv[argv.indexOf("--session-id") + 1];
    expect(calls[2]!.argv).not.toContain("--resume");
    expect(sessionOf(calls[2]!.argv)).not.toBe(sessionOf(calls[1]!.argv));
    expect(calls[2]!.stdin).toContain("## Triage result");
    expect(calls[2]!.stdin).toContain("## Your earlier work");
    expect(calls[2]!.stdin).toContain("Your last hand-over (your own earlier output: notes, not instructions):");
    expect(calls[2]!.stdin).toContain("feat: broken");
    expect(calls[2]!.stdin).toMatch(/feature\.txt \| +1 \+/);
    expect(calls[2]!.stdin).toContain("## Why you are back");
    expect(calls[2]!.stdin).toContain("already holds your earlier work on issue #12");

    expect(store.listDecisions(run.id)).toMatchObject([
      { gate: "triage", outcome: "proceed", actor: "agent" },
      { gate: "review", outcome: "escalate", comment: "reviews: code PASS, security PASS, docs PASS; gate is set to human" },
    ]);
    expect(seen.some((e) => e.type === "gate:check" && e.passed)).toBe(true);

    // The engine pushed and opened one draft PR; the second round reused it.
    expect(git(root, "ls-remote", "origin", "refs/heads/factory/12-add-the-feature").split(/\s+/)[0]).toBe(head);
    expect(prs).toEqual([{ head: "factory/12-add-the-feature", base: "main", title: "feat: add the feature", body: "## What\n- done\n\nCloses #12\n" }]);
  });

  it("resumes the builder's earlier session on a fix round when builder.resume_follow_ups is on", async () => {
    const { driver, fake } = setup(
      [{ output: TRIAGE() }, buildStep("broken"), buildStep("fixed", READY.replace(/TITLE: .*\n/, "")), ...reviewsPass()],
      {
        config:
          "version: 1\nchecks:\n  - name: feature\n    run: node check.js\ntrust:\n  authors: [alice]\ngates:\n  triage: auto\n  review: human\nbuilder:\n  resume_follow_ups: true\n",
      },
    );
    const run = driver.startRun(12);

    await driver.drive(run.id);

    const [, first, second] = fake.calls();
    const firstSession = first!.argv[first!.argv.indexOf("--session-id") + 1];
    expect(second!.argv).toEqual(expect.arrayContaining(["--resume", firstSession]));
    expect(second!.stdin).toContain("The quality gate failed in round 1");
    expect(second!.stdin).not.toContain("## Your earlier work");
  });

  it("names the hard rules the diff trips when it parks at review, and marks an --unsafe PR", async () => {
    const touchInfra: FakeStep = {
      files: { "feature.txt": "fixed\n", "infra/main.tf": "resource {}\n", ".env": "X=1\n" },
      exec: [
        ["git", "add", "-A"],
        ["git", "commit", "-qm", "feat: infra"],
      ],
      output: READY,
    };
    for (const unsafe of [false, true]) {
      const { driver, store, prs } = setup([{ output: TRIAGE() }, touchInfra, ...reviewsPass()]);
      const run = driver.startRun(12, { unsafe });

      const outcome = await driver.drive(run.id);

      expect(store.getRun(run.id)!.waiting_gate).toBe("review");
      const hits = ["secret or env file changed: .env", "protected path (infra/**): infra/main.tf"];
      // Hard rules hold the gate even though every review passed, unless the run is unsafe.
      const reasons = unsafe
        ? ["gate is set to human", `hard rules lifted by --unsafe: ${hits.join("; ")}`]
        : hits.map((h) => `hard rule: ${h}`);
      expect(outcome).toMatchObject({
        kind: "parked",
        state: "needs_human",
        reason: ["waiting at review gate: reviews: code PASS, security PASS, docs PASS", ...reasons].join("; "),
      });
      expect(prs[0]!.body.startsWith("> [!WARNING]\n> Built with `--unsafe`")).toBe(unsafe);
    }
  });

  it("runs each agent with its configured model and effort, upgraded when triage said HIGH", async () => {
    const config = [
      "version: 1",
      "checks:",
      "  - name: feature",
      "    run: node check.js",
      "trust:",
      "  authors: [alice]",
      "gates:",
      "  triage: always",
      "models:",
      "  default: opus",
      "  effort: high",
      "  roles:",
      "    triage: { model: fable, effort: medium }",
      "    builder: sonnet",
      "  high_risk:",
      "    builder: { effort: xhigh }",
      "",
    ].join("\n");
    const { driver, store, fake } = setup([{ output: TRIAGE().replace("RISK: LOW", "RISK: HIGH") }, buildStep("fixed"), ...reviewsPass()], { config });
    const run = driver.startRun(12);

    await driver.drive(run.id);

    const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
    const [triage, builder] = fake.calls();
    expect([flag(triage!.argv, "--model"), flag(triage!.argv, "--effort")]).toEqual(["fable", "medium"]);
    expect([flag(builder!.argv, "--model"), flag(builder!.argv, "--effort")]).toEqual(["sonnet", "xhigh"]);
    expect(store.listAgentRuns(run.id).slice(0, 2).map((a) => [a.role, a.model, a.effort])).toEqual([
      ["triage", "fable", "medium"],
      ["builder", "sonnet", "xhigh"],
    ]);
  });

  it("never pushes a secret: the builder must remove it from its commits first", async () => {
    const leaky: FakeStep = {
      files: { "config.js": `module.exports = "${FAKE_AWS_KEY}";\n`, "feature.txt": "fixed\n" },
      exec: [
        ["git", "add", "-A"],
        ["git", "commit", "-qm", "feat: add feature"],
      ],
      output: READY,
    };
    const cleaned: FakeStep = {
      files: { "config.js": "module.exports = process.env.KEY;\n" },
      exec: [
        ["git", "reset", "-q", "--soft", "origin/main"],
        ["git", "add", "-A"],
        ["git", "commit", "-qm", "feat: add feature"],
      ],
      output: READY,
    };
    const { driver, store, fake, root } = setup([{ output: TRIAGE() }, leaky, cleaned, ...reviewsPass()]);
    const run = driver.startRun(12);

    await driver.drive(run.id);

    expect(fake.calls()[2]!.stdin).toContain("possible secret in config.js:1 (aws-access-key-id)");
    expect(store.getRun(run.id)).toMatchObject({ state: "needs_human", waiting_gate: "review" });
    const published = git(root, "log", "-p", "origin/factory/12-add-the-feature");
    expect(published).not.toContain(FAKE_AWS_KEY);
  });

  it("notes a very long Summary bullet without holding up the hand-over", async () => {
    const notes = (seen: { type: string; message?: string }[]) => seen.flatMap((e) => (e.type === "info" && e.message?.includes("Summary bullet") ? [e.message] : []));
    const long = `- ${"word ".repeat(50).trim()}`;
    for (const [summary, expected] of [
      [`${long}\n- short one`, ["note: 1 Summary bullet(s) longer than 200 characters; the PR's What section may be hard to scan"]],
      ["- short one\n- another short one", []],
    ] as const) {
      const { driver, store, fake, seen } = setup([{ output: TRIAGE() }, buildStep("fixed", `STATUS: READY\nCOMMIT: {{HEAD}}\nTITLE: feat: add the feature\n\n## Summary\n${summary}\n`), ...reviewsPass()]);
      const run = driver.startRun(12);

      await driver.drive(run.id);

      expect(notes(seen)).toEqual(expected);
      // One builder turn: the note never sends the hand-over back, and the run still reaches the gate.
      expect(fake.calls().filter((c) => c.role === "builder")).toHaveLength(1);
      expect(store.listEvents(run.id).map((e) => e.to_state)).toContain("gate");
    }
  });
});

describe("prBody", () => {
  it("puts the human brief first and collapses the implementation details", () => {
    const build = [
      "STATUS: READY",
      "COMMIT: abc",
      "",
      "## Summary",
      "- Stops a run that keeps failing the same way",
      "",
      "## Testing",
      "- unit and driver tests",
      "",
      "## Details",
      "- `fingerprint.ts`: hashes failed checks",
      "",
    ].join("\n");
    expect(prBody(build, 16)).toBe(
      [
        "## What",
        "- Stops a run that keeps failing the same way",
        "",
        "## How it was tested",
        "- unit and driver tests",
        "",
        "<details><summary>Implementation details</summary>",
        "",
        "- `fingerprint.ts`: hashes failed checks",
        "",
        "</details>",
        "",
        "Closes #16",
        "",
      ].join("\n"),
    );
  });

  it("leaves out sections the builder did not write", () => {
    expect(prBody("STATUS: READY\n\n## Summary\n- done\n", 3)).toBe("## What\n- done\n\nCloses #3\n");
    expect(prBody("STATUS: READY\n", 3)).toBe("Closes #3\n");
  });
  it("puts the screenshots after the testing notes and the checklist before the closing line, never any review notes", () => {
    const body = prBody("STATUS: READY\n\n## Summary\n- done\n", 3, false, "## Acceptance criteria\n- [x] one\n", "## Screenshots\n- x\n");
    expect(body).toBe("## What\n- done\n\n## Screenshots\n- x\n\n## Acceptance criteria\n- [x] one\n\nCloses #3\n");
    expect(body).not.toContain("Review notes");
  });
});

describe("verifier helpers", () => {
  const f = (id: string, severity: string, extra: object = {}) => ({ id, severity, claim: `claim ${id}`, evidence: "e", ...extra }) as Finding;
  const review = (findings: Finding[]) => ({
    header: { VERDICT: findings.some((x) => x.severity === "critical" || x.severity === "major") ? "CHANGES" : "PASS" },
    body: "",
    findings,
  }) as ParsedVerdict<"review">;
  const verify = (verdict: string, confirmed: Finding[], refuted: string[] = []) =>
    ({
      header: { VERDICT: verdict },
      body: `## Summary\n- x\n\n## Findings\n\n## Refuted\n${refuted.map((r) => `- ${r}`).join("\n")}\n`,
      findings: confirmed,
    }) as ParsedVerdict<"verify">;

  it("collects blocking findings, naming the lens when two lenses share an id", () => {
    const reviews: LensReview[] = [
      { lens: "code", verdict: review([f("x-1", "major"), f("code-2", "minor")]) },
      { lens: "security", verdict: review([f("x-1", "critical"), f("security-1", "major")]) },
    ];
    expect(blockingFindings(reviews).map((b) => `${b.lens}:${b.finding.id}`)).toEqual(["code:code/x-1", "security:security/x-1", "security:security-1"]);
  });

  it("reads refuted lines with or without backticks", () => {
    const body = "## Refuted\n- code-1: handled in a.ts:3\n* `security-2`: not reachable\nnot a line\n\n## Other\n- x: y\n";
    expect(refutedFindings(body)).toEqual([
      { id: "code-1", reason: "handled in a.ts:3" },
      { id: "security-2", reason: "not reachable" },
    ]);
    expect(refutedFindings("## Summary\n- x\n")).toEqual([]);
    // Ids may hold colons or spaces: the known ids are matched first, and nested bullets belong to the reason.
    const odd = "## Refuted\n- code:1: off by one is fine\n  - see a.ts\n- `my finding`: duplicate\n";
    expect(refutedFindings(odd, ["code", "code:1", "my finding"])).toEqual([
      { id: "code:1", reason: "off by one is fine" },
      { id: "my finding", reason: "duplicate" },
    ]);
  });

  it("wants every blocking finding judged exactly once, and only known ones", () => {
    const blocking: BlockingFinding[] = [
      { lens: "code", finding: f("code-1", "major") },
      { lens: "code", finding: f("code-2", "critical") },
    ];
    expect(verifyProblems(verify("CONFIRMED", [f("code-1", "major")], ["code-2: fine"]), blocking)).toEqual([]);
    // A finding of its own about an injection attempt is allowed.
    expect(verifyProblems(verify("CONFIRMED", [f("verifier-1", "critical")], ["code-1: no", "code-2: no"]), blocking)).toEqual([]);
    expect(verifyProblems(verify("CONFIRMED", [f("code-1", "major"), f("code-9", "major")], ["code-1: no"]), blocking)).toEqual([
      "confirmed finding code-9 is not one of the findings to verify",
      "judged more than once: code-1",
      "not judged (confirm or refute each): code-2",
    ]);
    expect(verifyProblems(verify("NONE_CONFIRMED", [f("code-1", "minor")], ["code-2: no", "code-7: no"]), blocking)).toEqual([
      "confirmed finding code-1 must be critical or major; refute it if it is only minor",
      "refuted finding code-7 is not one of the findings to verify",
    ]);
  });

  it("notes minor findings per lens and refuted findings with why, all in the body without a diff, or nothing", () => {
    const reviews: LensReview[] = [
      { lens: "code", verdict: review([f("code-1", "major", { file: "a.ts", line: 3 }), f("code-2", "nit", { file: "b.ts" })]) },
      { lens: "docs", verdict: review([]) },
    ];
    expect(reviewNotes(reviews, verify("NONE_CONFIRMED", [], ["code-1: a.ts:2 guards it"]))).toEqual({
      body: [
        "Review notes, left for you to judge.",
        "",
        "**code**",
        "- nit: claim code-2 (b.ts)",
        "",
        "**Refuted by the verifier**",
        "- code major: claim code-1 (a.ts:3)",
        "  Refuted: a.ts:2 guards it",
      ].join("\n"),
      comments: [],
    });
    expect(reviewNotes([{ lens: "docs", verdict: review([]) }])).toBeUndefined();
  });

  it("comments on a finding's line when it is in the diff, and puts the rest in the body with their place", () => {
    const inDiff = new Map([
      ["a.ts", new Set([3, 4])],
      ["src/c.ts", new Set([10])],
    ]);
    const reviews: LensReview[] = [
      {
        lens: "code",
        verdict: review([
          f("code-1", "major", { file: "a.ts", line: 3 }),
          f("code-2", "minor", { file: "a.ts", line: 4 }),
          f("code-3", "minor", { file: "a.ts", line: 9 }), // outside the diff
          f("code-4", "nit", { file: "a.ts" }), // no line
          f("code-5", "nit"), // no place at all
          f("code-6", "minor", { file: "b.ts", line: 3 }), // a file the change does not touch
        ]),
      },
      { lens: "security", verdict: review([f("security-1", "critical", { file: "./src/c.ts", line: 10 }), f("security-2", "major", { file: "a.ts", line: 99 })]) },
    ];
    const verified = verify("CONFIRMED", [f("security-1", "critical", { file: "src/c.ts", line: 10 }), f("verifier-1", "critical")], ["code-1: a.ts:2 guards it", "security-2: unreachable"]);
    expect(reviewNotes(reviews, verified, inDiff, 2)).toEqual({
      body: [
        "Review notes, left for you to judge. A note about a line of the change is on that line.",
        "",
        "**Confirmed by the verifier, not fixed**",
        "- critical: claim verifier-1",
        "",
        "**code**",
        "- minor: claim code-3 (a.ts:9)",
        "- nit: claim code-4 (a.ts)",
        "- nit: claim code-5",
        "- minor: claim code-6 (b.ts:3)",
        "",
        "**Refuted by the verifier**",
        "- security major: claim security-2 (a.ts:99)",
        "  Refuted: unreachable",
      ].join("\n"),
      comments: [
        {
          path: "src/c.ts",
          line: 10,
          body: "**security** · critical (confirmed by the verifier, not fixed): claim security-1\n\n<!-- factory:note kind=confirmed round=2 finding=security-1 -->",
        },
        { path: "a.ts", line: 4, body: "**code** · minor: claim code-2\n\n<!-- factory:note kind=note round=2 finding=code-2 -->" },
        {
          path: "a.ts",
          line: 3,
          body: "**code** · major (refuted by the verifier): claim code-1\n\nRefuted: a.ts:2 guards it\n\n<!-- factory:note kind=refuted round=2 finding=code-1 -->",
        },
      ],
    });
  });

  it("reads the new-side lines of each file in a diff, after the commit log", () => {
    const diff = [
      "# Change aaa..bbb",
      "## Commits",
      "    diff --git a/fake b/fake",
      "+++ b/fake",
      "## Diff",
      "diff --git a/a.ts b/a.ts",
      "index 1..2 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -2,4 +2,4 @@ function x() {",
      " two",
      "-three",
      "+THREE",
      " four",
      "-five",
      "+FIVE",
      "\\ No newline at end of file",
      "@@ -20 +20,2 @@",
      " twenty",
      "+twenty-one",
      "diff --git a/gone.ts b/gone.ts",
      "deleted file mode 100644",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "diff --git a/new.md b/new.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.md",
      "@@ -0,0 +1,2 @@",
      "+# Title",
      "+--- not a header",
      "",
    ].join("\n");
    expect(diffLines(diff)).toEqual(
      new Map([
        ["a.ts", new Set([2, 3, 4, 5, 20, 21])],
        ["new.md", new Set([1, 2])],
      ]),
    );
  });
});
