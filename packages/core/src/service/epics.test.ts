import { describe, expect, it } from "vitest";
import { factoryConfigSchema, snapshotSchema } from "@factory/shared";
import type { GithubPort, IssueHierarchy, LinkedIssue } from "../github/port.js";
import { PipelineDriver, type DriverDeps } from "../pipeline/driver.js";
import { readyToStart, waitingToStart } from "../scheduler/start-limit.js";
import { exportSnapshot, importSnapshot } from "../store/snapshot.js";
import { NEVER_SYNCED, Store } from "../store/store.js";
import type { CommandRunner } from "../util/exec.js";
import { epicNote, epicStart, setIssuePriority, unqueueIssue } from "./epics.js";
import { ensureQueued, type ServiceContext } from "./runs.js";

/**
 * A project on a fake GitHub: `tree` has each epic's sub-issues, `closed` the closed issues and
 * `blocked` what issues are blocked by. #1 to #20 exist. Nothing is synced unless `sync` says so.
 */
function setup(tree: Record<number, number[]>, sync: number[] = []) {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "shop", repo_path: "/shop", github_repo: "acme/shop" });
  const ctx: ServiceContext = { store, project, config: factoryConfigSchema.parse({ version: 1, trust: { authors: ["alice"] } }) };
  const closed = new Set<number>();
  const blocked: Record<number, number[]> = {};
  const titles: Record<number, string> = {};
  const gh = { fail: undefined as number | undefined, offline: false };
  const stateOf = (n: number) => (closed.has(n) ? ("closed" as const) : ("open" as const));
  const run: CommandRunner = (_cmd, args) => {
    const issue = (n: number) => ({ number: n, title: titles[n] ?? `Issue ${n}`, body: "", state: stateOf(n).toUpperCase(), author: { login: "alice" }, labels: [], url: "u", updatedAt: "2026-01-01T00:00:00Z" });
    if (args[1] === "list") {
      const open = Array.from({ length: 20 }, (_, i) => i + 1).filter((n) => !closed.has(n) && n !== gh.fail);
      return { code: 0, stdout: JSON.stringify(open.map(issue)), stderr: "" };
    }
    const n = Number(args[2]);
    if (args[1] !== "view" || n > 20 || n === gh.fail) return { code: 1, stdout: "", stderr: "no access" };
    return { code: 0, stdout: JSON.stringify(issue(n)), stderr: "" };
  };
  const github = {
    hierarchy: (numbers: number[]) => {
      if (gh.offline) throw new Error("no network");
      return new Map(numbers.map((n): [number, IssueHierarchy] => [n, { parent: Object.keys(tree).map(Number).find((p) => tree[p]!.includes(n)), subIssues: (tree[n] ?? []).map((s) => ({ number: s, state: stateOf(s) })) }]));
    },
    blockedBy: (numbers: number[]) => new Map(numbers.map((n): [number, LinkedIssue[]] => [n, (blocked[n] ?? []).map((b) => ({ number: b, state: closed.has(b) ? "done" : "open" }))])),
    completion: () => new Map(),
  } as unknown as GithubPort;
  const deps = { run, github };
  const local = (number: number) => store.upsertIssue(project.id, { number, title: `Issue ${number}`, body: "", state: stateOf(number), author: "alice", labels: [], label_colors: {}, url: "u", gh_updated_at: "2026-01-01T00:00:00Z" });
  for (const n of sync) local(n);
  const queued = () => store.listIssues({ project_id: project.id, queued: true }).map((i) => i.number);
  const tracked = () => store.listIssues({ project_id: project.id }).filter((i) => i.tracked_at).map((i) => i.number).sort((a, b) => a - b);
  const queue = (n: number) => ensureQueued(ctx, n, deps);
  const unqueue = (n: number) => unqueueIssue(ctx, n).subIssues;
  const start = (n: number, state?: "build" | "failed") => {
    const made = store.createRun({ project_id: project.id, title: "t", issue_number: n });
    if (state) store.writeState(made.id, state);
    return made;
  };
  return { store, project, ctx, closed, blocked, titles, gh, tree, deps, local, queued, tracked, queue, unqueue, start };
}

describe("queueing an epic", () => {
  it("queues its open sub-issues in their order, and tracks the epic instead of queueing it", () => {
    const s = setup({ 1: [7, 3, 5, 4] });
    s.closed.add(5);
    const result = s.queue(1);
    expect(result).toMatchObject({ issue: { number: 1 }, queued: true, epic: { queued: [7, 3, 4] } });
    expect(result.epic!.issues.map((i) => i.number)).toEqual([7, 3, 4]);
    expect(s.queued()).toEqual([7, 3, 4]);
    expect(waitingToStart(s.store, s.project.id).map((i) => i.number)).toEqual([7, 3, 4]);
    expect(s.tracked()).toEqual([1]);
    expect(epicNote(s.store, s.store.getIssue(s.project.id, 1)!)).toBe("tracking 3 sub-issues");
  });

  it("goes down through epics inside it, without ending in a loop", () => {
    const s = setup({ 1: [2, 6], 2: [3, 4], 4: [5] });
    expect(s.queue(1).epic!.queued).toEqual([3, 5, 6]);
    expect(s.tracked()).toEqual([1, 2, 4]);
    const loop = setup({ 1: [2], 2: [1, 3] });
    expect(loop.queue(1).epic!.queued).toEqual([3]);
  });

  it("queues what was added since when it is queued again, and nothing before that", () => {
    const s = setup({ 1: [2] });
    s.queue(1);
    s.tree[1] = [2, 3];
    expect(s.queued()).toEqual([2]);
    expect(s.queue(1)).toMatchObject({ queued: false, epic: { queued: [3] } });
    expect(s.queued()).toEqual([2, 3]);
  });

  it("queues nothing at all when one of them can't be fetched, or none is open", () => {
    const s = setup({ 1: [2, 3] });
    s.gh.fail = 3;
    expect(() => s.queue(1)).toThrow(/^Could not fetch sub-issue #3 of #1: /);
    expect([s.queued(), s.tracked()]).toEqual([[], []]);
    const done = setup({ 1: [2] });
    done.closed.add(2);
    expect(() => done.queue(1)).toThrow(/#1 is an epic and has no open sub-issues left/);
    expect([done.queued(), done.tracked()]).toEqual([[], []]);
  });

  it("goes by what the last sync found when the sub-issues can't be read", () => {
    const s = setup({}, [1, 2]);
    s.store.setSubIssues(s.project.id, 1, [{ number: 2, state: "open" }]);
    s.gh.offline = true;
    expect(s.queue(1).epic!.queued).toEqual([2]);
  });

  it("reads the sub-issues as they are now: edited or reopened since the last sync", () => {
    const s = setup({ 1: [2, 3] }, [1, 2, 3]);
    s.store.closeIssue(s.project.id, 3);
    s.titles[2] = "Edited";
    expect(s.queue(1).epic!.issues.map((i) => i.title)).toEqual(["Edited", "Issue 3"]);
  });

  it("notices sub-issues an issue that is queued already got since the last sync", () => {
    const s = setup({}, [1, 2]);
    s.queue(1);
    s.tree[1] = [2];
    expect(s.queue(1).epic!.queued).toEqual([2]);
    expect([s.queued(), s.tracked()]).toEqual([[2], [1]]);
  });

  it("refuses a queued issue that got sub-issues and was closed since the last sync", () => {
    const s = setup({}, [1, 2]);
    s.queue(1);
    s.tree[1] = [2];
    s.closed.add(1);
    expect(() => s.queue(1)).toThrow("Issue #1 is closed.");
    expect([s.queued(), s.tracked()]).toEqual([[], []]);
  });

  it("lets a run from before it was an epic go on, also when its issue was not queued any more", () => {
    const s = setup({ 1: [2] }, [1]);
    s.start(1, "build");
    // `factory run` continues that run and leaves the sub-issues.
    expect(ensureQueued(s.ctx, 1, s.deps, { toRun: true }).epic).toBeUndefined();
    expect([s.queued(), s.tracked()]).toEqual([[1], []]);
    s.unqueue(1);
    expect(s.queue(1).epic!.queued).toEqual([2]);
    expect(s.queued().sort()).toEqual([1, 2]);
    expect(s.tracked()).toEqual([1]);
  });

  it("stops tracking an issue that lost its sub-issues while it was queued for its own run", () => {
    const s = setup({ 1: [2] }, [1]);
    const run = s.start(1, "build");
    s.queue(1);
    delete s.tree[1];
    s.store.setSubIssues(s.project.id, 1, []);
    s.store.writeState(run.id, "failed");
    s.queue(1);
    expect(s.tracked()).toEqual([]);
  });

  it("leaves a sub-issue with a run going on alone, so it gets no second run", () => {
    const s = setup({ 1: [2, 3] }, [2]);
    const run = s.start(2, "build");
    expect(s.queue(1).epic).toMatchObject({ queued: [3] });
    s.store.writeState(run.id, "failed");
    expect(waitingToStart(s.store, s.project.id).map((i) => i.number)).toEqual([3]);
  });

  it("takes over an issue queued before it got sub-issues, and never starts it", () => {
    const s = setup({}, [1, 2]);
    s.queue(1);
    s.store.setSubIssues(s.project.id, 1, [{ number: 2, state: "open" }]);
    expect(waitingToStart(s.store, s.project.id)).toEqual([]);
    expect(epicNote(s.store, s.store.getIssue(s.project.id, 1)!)).toMatch(/queue it again/);
    s.tree[1] = [2];
    s.queue(1);
    expect([s.queued(), s.tracked()]).toEqual([[2], [1]]);
  });

  it("queues an issue that lost its sub-issues like any other", () => {
    const s = setup({ 1: [2] });
    s.queue(1);
    delete s.tree[1];
    s.store.setSubIssues(s.project.id, 1, []);
    expect(epicNote(s.store, s.store.getIssue(s.project.id, 1)!)).toMatch(/no sub-issues any more/);
    expect(s.queue(1).epic).toBeUndefined();
    expect([s.queued(), s.tracked()]).toEqual([[2, 1], []]);
  });
});

describe("unqueueing an epic", () => {
  it("takes off what it queued that hasn't started, at every level, and leaves what a human queued", () => {
    const s = setup({ 1: [2, 3, 4, 8], 4: [5, 6] });
    s.queue(3);
    s.queue(1);
    // Asked for by hand after the epic queued it: from then on it is the human's.
    s.queue(5);
    s.start(8, "build");
    expect(s.unqueue(1)).toEqual([2, 6]);
    expect(s.queued()).toEqual([3, 5, 8]);
    expect(s.tracked()).toEqual([]);
  });

  it("leaves an epic inside it that was queued by hand", () => {
    const s = setup({ 1: [2, 3], 2: [4] });
    s.queue(2);
    s.queue(1);
    expect(s.unqueue(1)).toEqual([3]);
    expect([s.queued(), s.tracked()]).toEqual([[4], [2]]);
  });

  it("takes off one whose run failed, so queueing the epic again tries it again", () => {
    const s = setup({ 1: [2, 3] });
    s.queue(1);
    const run = s.start(2, "build");
    expect(s.unqueue(1)).toEqual([3]);
    s.store.writeState(run.id, "failed");
    expect(s.unqueue(1)).toEqual([2]);
    expect(s.queue(1).epic!.queued).toEqual([2, 3]);
    expect(waitingToStart(s.store, s.project.id).map((i) => i.number)).toEqual([2, 3]);
  });

  it("takes off an issue as before", () => {
    const s = setup({});
    s.queue(1);
    expect(s.unqueue(1)).toEqual([]);
    expect(s.queued()).toEqual([]);
  });
});

describe("a tracked epic", () => {
  it("passes a priority set by hand on to the sub-issues it queued", () => {
    const s = setup({ 1: [2, 3], 3: [4] });
    s.queue(2);
    s.queue(1);
    setIssuePriority(s.ctx, 1, 0);
    expect([1, 2, 3, 4].map((n) => s.store.getIssue(s.project.id, n)!.priority)).toEqual([0, null, 0, 0]);
  });

  it("stops being tracked once it is closed", () => {
    const s = setup({ 1: [2] });
    s.queue(1);
    s.closed.add(1);
    s.local(1);
    expect(s.tracked()).toEqual([]);
    s.queue(3);
    s.store.closeIssue(s.project.id, 3);
    expect(s.store.getIssue(s.project.id, 3)).toMatchObject({ queued_at: null, tracked_at: null, queued_by: null });
  });

  it("is never started as a run, though one from before goes on", () => {
    const s = setup({}, [1]);
    s.queue(1);
    const driver = new PipelineDriver({ store: s.store, project: s.project, config: s.ctx.config } as unknown as DriverDeps);
    s.store.setSubIssues(s.project.id, 1, [{ number: 2, state: "open" }]);
    expect(() => driver.startRun(1)).toThrow("issue #1 is an epic: its sub-issues are built, not the issue itself");
    const before = s.start(1, "build");
    expect(driver.startRun(1).id).toBe(before.id);
  });

  it("says which sub-issues can start or continue now, and what holds the others", () => {
    const s = setup({ 1: [2, 3, 4, 5, 6, 7, 8] });
    s.blocked[3] = [2];
    const { epic } = s.queue(1);
    s.store.acquireLease(s.start(4, "build").id, "someone", 60_000);
    s.start(5, "build");
    s.store.setPaused(s.start(6, "build").id, true);
    s.start(7, "failed");
    const parked = s.start(8);
    s.store.writeState(parked.id, "needs_human");
    const { ready, waiting } = epicStart(s.ctx, epic!.issues, s.deps);
    expect(ready.map((i) => i.number)).toEqual([5, 2]);
    expect(waiting.map((w) => [w.issue.number, w.reason])).toEqual([
      [3, "waiting on #2"],
      [4, "its run is going on already"],
      [6, "its run is paused; continue it with `factory run 6`"],
      [7, "its last run is failed; try again with `factory run 7`"],
      [8, `its run is needs_human; see \`factory show ${parked.id}\``],
    ]);
    expect(readyToStart(s.store, s.project.id).map((i) => i.number)).toEqual([2]);
    s.closed.add(2);
    s.local(2);
    expect(epicStart(s.ctx, epic!.issues.slice(1, 2), s.deps).ready.map((i) => i.number)).toEqual([3]);
  });

  it("keeps a sub-issue queued by hand on either machine when the queues are merged", () => {
    const a = setup({ 1: [2, 3] });
    a.queue(1);
    const b = setup({ 1: [2, 3] });
    b.queue(1);
    b.queue(2);
    const file = JSON.parse(JSON.stringify(exportSnapshot(b.store, b.project).snapshot));
    importSnapshot(a.store, a.project, file);
    expect(a.unqueue(1)).toEqual([3]);
    // The other way round, and with b's entry the older one.
    importSnapshot(b.store, b.project, JSON.parse(JSON.stringify(exportSnapshot(a.store, a.project).snapshot)));
    expect(b.unqueue(1)).toEqual([3]);
  });

  it("reads a file from before epics as queued by hand", () => {
    const s = setup({ 1: [2] });
    s.queue(1);
    const file = JSON.parse(JSON.stringify(exportSnapshot(s.store, s.project).snapshot)) as { issues: Record<string, unknown>[] };
    for (const issue of file.issues) {
      delete issue.tracked_at;
      delete issue.queued_by;
    }
    const other = setup({ 1: [2] });
    importSnapshot(other.store, other.project, snapshotSchema.parse(file));
    expect([other.queued(), other.tracked()]).toEqual([[2], []]);
  });

  it("moves to another machine with its sub-issues", () => {
    const s = setup({ 1: [2, 3] });
    s.queue(3);
    s.queue(1);
    const { snapshot } = exportSnapshot(s.store, s.project);
    const other = setup({ 1: [2, 3] }, [2]);
    importSnapshot(other.store, other.project, JSON.parse(JSON.stringify(snapshot)));
    expect([other.queued(), other.tracked()]).toEqual([[3, 2], [1]]);
    expect(other.store.getIssue(other.project.id, 1)!.synced_at).toBe(NEVER_SYNCED);
    expect(other.unqueue(1)).toEqual([2]);
    expect(other.queued()).toEqual([3]);
  });
});
