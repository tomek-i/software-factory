import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCommand, Store, type CommandRunner, type GithubPort } from "@factory/core";
import { runInit } from "./init.js";
import { createStyle, styleFor } from "../style.js";
import { runIssues, runQueue, runSync } from "./issues.js";
import { runStatus } from "./runs.js";

// eslint-disable-next-line no-control-regex -- matching escape characters is the point
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

const issue = (number: number, state = "OPEN", author = "alice") => ({
  number,
  title: `Issue ${number}`,
  body: "",
  state,
  author: { login: author },
  labels: [],
  url: `https://github.com/acme/shop/issues/${number}`,
  updatedAt: "2026-11-01T00:00:00Z",
});

/**
 * Real git, fake gh logged in as alice. Lists #1 (alice) and #2 (mallory, untrusted);
 * view serves any number, with #9 closed and #404 missing.
 */
const run: CommandRunner = (cmd, args, opts) => {
  if (cmd !== "gh") return runCommand(cmd, args, opts);
  // Issues without links to others.
  if (args[1] === "graphql") return { code: 0, stdout: JSON.stringify({ data: { repository: Object.fromEntries([...args.join(" ").matchAll(/n\d+(?=:issue)/g)].map(([n]) => [n, { blockedBy: { totalCount: 0, nodes: [] }, subIssues: { totalCount: 0, nodes: [] } }])) } }), stderr: "" };
  if (args[0] === "api") return { code: 0, stdout: "alice", stderr: "" };
  if (args[1] === "list") return { code: 0, stdout: JSON.stringify([issue(1), issue(2, "OPEN", "mallory")]), stderr: "" };
  if (args[1] === "view") {
    const n = Number(args[2]);
    if (n === 404) return { code: 1, stdout: "", stderr: "Could not resolve to an issue" };
    return { code: 0, stdout: JSON.stringify(issue(n, n === 9 ? "CLOSED" : "OPEN", n === 2 ? "mallory" : "alice")), stderr: "" };
  }
  return { code: 0, stdout: "", stderr: "" };
};

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-issues-"));
  runCommand("git", ["init", "-q"], { cwd: dir });
  runCommand("git", ["remote", "add", "origin", "https://github.com/acme/shop.git"], { cwd: dir });
  runInit(dir, run);
  return dir;
}

describe("issue commands", () => {
  it("syncs, queues and lists issues", () => {
    const dir = repo();

    expect(runSync(dir, run)).toBe("Synced acme/shop: 2 open, 0 closed since last sync, 0 queued.");
    expect(runQueue(dir, ["#1"], true, run)).toBe("Queued #1 Issue 1");

    const all = runIssues(dir, {}, run);
    expect(all).toContain("Q #1  Issue 1  @alice");
    expect(all).toContain("  #2  Issue 2  @mallory (untrusted)");

    expect(runIssues(dir, { queued: true }, run)).toBe("Q #1  Issue 1  @alice");
    expect(runQueue(dir, ["1"], false, run)).toBe("Unqueued #1 Issue 1");
    expect(runIssues(dir, { queued: true }, run)).toBe("No issues.");
  });

  it("shows priorities and blockers beside issues, and the queue in the order it starts", () => {
    const dir = repo();
    const linked: CommandRunner = (cmd, args, opts) => {
      if (cmd !== "gh" || args[1] !== "graphql" || !args.join(" ").includes("blockedBy")) return run(cmd, args, opts);
      return { code: 0, stdout: JSON.stringify({ data: { repository: { n1: { blockedBy: { totalCount: 1, nodes: [{ number: 246, state: "OPEN", repository: { nameWithOwner: "acme/shop" } }] } }, n2: { blockedBy: { totalCount: 0, nodes: [] } } } } }), stderr: "" };
    };
    runSync(dir, linked);
    runQueue(dir, ["1", "2"], true, linked);
    expect(runQueue(dir, ["2"], true, linked, undefined, { priority: "p1" })).toMatch(/^Queued #2 as p1 Issue 2\n/);
    runSync(dir, linked);

    expect(runIssues(dir, { queued: true }, linked)).toBe("Q #2  Issue 2  @mallory (untrusted)  p1\nQ #1  Issue 1  @alice  waiting on #246");
    expect(runStatus(dir, {}, { run: linked })).toContain("Queued: #2 (p1), #1 (waiting on #246)");
    expect(runQueue(dir, ["2"], true, linked, undefined, { priority: "label" })).toMatch(/^Queued #2 with its labels' priority Issue 2\n/);
    expect(runIssues(dir, {}, linked)).not.toContain("p1");
    expect(() => runQueue(dir, ["2"], true, linked, undefined, { priority: "p7" })).toThrow(/--priority wants p0, p1, p2 or p3/);
  });

  it("still syncs when what the queued issues depend on can't be read", () => {
    const dir = repo();
    runQueue(dir, ["1"], true, run);
    const offline: CommandRunner = (cmd, args, opts) => (args[1] === "graphql" ? { code: 1, stdout: "", stderr: "no network" } : run(cmd, args, opts));
    expect(runSync(dir, offline)).toMatch(/^warning: could not read the sub-issues: .*no network; could not read what the queued issues depend on: .*no network\nSynced acme\/shop: 2 open/);
  });

  it("reads the issues' sub-issues with the sync", () => {
    const dir = repo();
    const epic: CommandRunner = (cmd, args, opts) => {
      if (cmd !== "gh" || !args.join(" ").includes("subIssues")) return run(cmd, args, opts);
      const repository = { nameWithOwner: "acme/shop" };
      const nodes = [{ number: 2, state: "OPEN", repository }];
      return { code: 0, stdout: JSON.stringify({ data: { repository: { n1: { repository, subIssues: { totalCount: 1, nodes } }, n2: { repository, parent: { number: 1, repository }, subIssues: { totalCount: 0, nodes: [] } } } } }), stderr: "" };
    };
    expect(runSync(dir, epic)).toMatch(/^Synced/);
    const store = new Store(join(dir, ".factory", "factory.db"));
    const { id } = store.listProjects()[0]!;
    expect(store.subIssuesOf(id, 1)).toEqual([{ number: 2, state: "open" }]);
    expect(store.parentOf(id, 2)).toBe(1);
    store.close();
  });

  it("queues an epic's sub-issues, shows it as tracked, and takes them off with it", () => {
    const dir = repo();
    const epic: CommandRunner = (cmd, args, opts) => {
      const query = args.join(" ");
      if (cmd === "gh" && args[1] === "list") return { code: 0, stdout: JSON.stringify([issue(1), issue(2, "OPEN", "mallory"), issue(5)]), stderr: "" };
      if (cmd !== "gh" || !query.includes("subIssues")) return run(cmd, args, opts);
      const repository = { nameWithOwner: "acme/shop" };
      const nodes = [5, 2].map((number) => ({ number, state: "OPEN", repository }));
      const answer = (n: string) => ({ repository, parent: n === "n1" ? null : { number: 1, repository }, subIssues: n === "n1" ? { totalCount: 2, nodes } : { totalCount: 0, nodes: [] } });
      return { code: 0, stdout: JSON.stringify({ data: { repository: Object.fromEntries([...query.matchAll(/n\d+(?=:issue)/g)].map(([n]) => [n, answer(n)])) } }), stderr: "" };
    };
    runSync(dir, epic);
    expect(runQueue(dir, ["2"], true, epic)).toMatch(/^Queued #2 Issue 2\n/);
    expect(runQueue(dir, ["1"], true, epic, undefined, { priority: "p1" })).toBe("Tracking epic #1 as p1 Issue 1\n  queued its sub-issues #5\n  queued or running before: #2");
    expect(runIssues(dir, { queued: true }, epic)).toBe("Q #5  Issue 5  @alice  p1\nQ #2  Issue 2  @mallory (untrusted)");
    expect(runIssues(dir, {}, epic)).toContain("  #1  Issue 1  @alice  p1, tracking 2 sub-issues");
    expect(runStatus(dir, {}, { run: epic })).toContain("Epics: #1 (tracking 2 sub-issues)");
    expect(runQueue(dir, ["1"], false, epic)).toBe("Unqueued #1 Issue 1, with #5");
    expect(runIssues(dir, { queued: true }, epic)).toBe("Q #2  Issue 2  @mallory (untrusted)");

    // A stranger's sub-issue is queued with the epic like any other, and the text says what that means.
    runQueue(dir, ["2"], false, epic);
    expect(runQueue(dir, ["1"], true, epic)).toBe("Tracking epic #1 Issue 1\n  queued its sub-issues #5, #2\n  author not in trust.authors, so triage will wait for your approval: #2");
  });

  it("treats an issue the factory created as trusted, also after syncing it again", () => {
    const dir = repo();
    runSync(dir, run);
    const store = new Store(join(dir, ".factory", "factory.db"));
    store.markCreatedByFactory(store.listProjects()[0]!.id, 2);
    store.close();

    runSync(dir, run);

    expect(runIssues(dir, {}, run)).toContain("  #2  Issue 2  @mallory\n");
    expect(runQueue(dir, ["2"], true, run)).toBe("Queued #2 Issue 2");
  });

  it("lets you queue an untrusted issue but says what that means", () => {
    const dir = repo();
    runSync(dir, run);
    const output = runQueue(dir, ["2"], true, run);
    expect(output).toMatch(/^Queued #2 Issue 2\n/);
    expect(output).toContain("triage will wait for your approval");
  });

  it("fetches an unsynced issue when queueing it, and skips closed ones", () => {
    const dir = repo();
    expect(runQueue(dir, ["5", "9", "404"], true, run)).toBe(
      "Queued #5 Issue 5\nSkipped #9: Issue #9 is closed.\nSkipped #404: Could not fetch issue #404: gh issue view failed: Could not resolve to an issue",
    );
  });

  it("styles the list without changing its text or alignment, and not at all with NO_COLOR or a pipe", () => {
    const dir = repo();
    runSync(dir, run);
    runQueue(dir, ["10"], true, run);

    const coloured = runIssues(dir, {}, run, createStyle(true));
    expect(coloured).toContain("\x1b[");
    expect(strip(coloured)).toBe(runIssues(dir, {}, run));
    expect(strip(coloured)).toContain("  #2   Issue 2  @mallory (untrusted)");

    for (const style of [styleFor({ isTTY: true }, { NO_COLOR: "1" }), styleFor({ isTTY: false }, {})]) {
      expect(runIssues(dir, {}, run, style)).toBe(runIssues(dir, {}, run));
    }
  });

  it("finishes runs whose PR was merged on GitHub when syncing", () => {
    const dir = repo();
    const store = new Store(join(dir, ".factory", "factory.db"));
    const created = store.createRun({ project_id: store.listProjects()[0]!.id, title: "t", issue_number: 1 });
    store.writeState(created.id, "needs_human", { pr_number: 3, waiting_gate: "review" });
    store.close();
    const github: GithubPort = {
      commentOnIssue: () => undefined,
      findComment: () => undefined,
      issueComments: () => [],
      editComment: () => undefined,
      commentBody: () => "",
      ownIssueBody: () => undefined,
      editIssueBody: () => undefined,
      setIssueLabels: () => undefined,
      findPullRequest: () => undefined,
      createDraftPullRequest: () => 1,
      createPullRequest: () => 1,
      findOpenPullRequests: () => [],
      updatePullRequest: () => undefined,
    markReady: () => undefined,
    mergePullRequest: () => undefined,
    requiredChecks: () => [],
    pullRequestChecks: () => [],
    pullRequestDiff: () => ({ head: "h", additions: 0, deletions: 0, changedFiles: 0 }),
    unresolvedReviewThreads: () => [],
    replyToReviewThread: () => undefined,
    resolveReviewThread: () => undefined,
    createIssue: () => {
      throw new Error("no issues here");
    },
      codeScanningAlerts: () => [],
      dismissCodeScanningAlert: () => undefined,
      hasReview: () => false,
      createReview: () => undefined,
      pullRequestState: (number) => ({ number, state: "merged", draft: false, head: "h", mergeCommit: "c".repeat(40) }),
      blockedBy: () => new Map(),
      hierarchy: () => new Map(),
      completion: () => new Map(),
      issueState: (number) => ({ number, state: "open", closedBy: [] }),
      closePullRequest: () => undefined,
    };

    expect(runSync(dir, run, github)).toBe(`${created.id}: PR #3 merged -> done\nSynced acme/shop: 2 open, 0 closed since last sync, 0 queued.`);
    expect(runSync(dir, run, github)).toBe("Synced acme/shop: 2 open, 0 closed since last sync, 0 queued.");
  });

  it("rejects things that are not issue numbers", () => {
    const dir = repo();
    expect(() => runQueue(dir, ["abc"], true, run)).toThrow(/not an issue number/);
  });

  it("asks for init in an unregistered repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-issues-"));
    runCommand("git", ["init", "-q"], { cwd: dir });
    expect(() => runSync(dir, run)).toThrow(/factory init/);
  });
});

describe("the start limit", () => {
  /** A queued #1, and `started` runs on other issues: done, as a day's work leaves them. */
  function project(started: number, queue = true) {
    const dir = repo();
    runSync(dir, run);
    if (queue) runQueue(dir, ["1"], true, run);
    const store = new Store(join(dir, ".factory", "factory.db"));
    const id = store.listProjects()[0]!.id;
    for (let i = 0; i < started; i++) store.writeState(store.createRun({ project_id: id, title: `Run ${i}`, issue_number: 100 + i }).id, "done");
    store.close();
    return dir;
  }
  const line = /Start limit reached: 10 runs started in the last 24 h \(github\.max_starts_per_day\)\. The next queued issue can start at (\d{4}-\d\d-\d\d )?\d\d:\d\d\./;

  it("is named, with the time of the next start, when it holds a queued issue back", () => {
    const dir = project(10);

    expect(runIssues(dir, {}, run)).toMatch(line);
    expect(runIssues(dir, { queued: true }, run)).toMatch(line);
    expect(runStatus(dir, {}, { run })).toMatch(line);
  });

  it("is not mentioned under the limit, or with nothing queued", () => {
    const under = project(9);
    const idle = project(10, false);

    for (const dir of [under, idle]) {
      expect(runIssues(dir, {}, run)).not.toContain("Start limit");
      expect(runStatus(dir, {}, { run })).not.toContain("Start limit");
    }
  });
});
