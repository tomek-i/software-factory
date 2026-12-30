import { describe, expect, it, vi } from "vitest";
import { factoryConfigSchema, isTerminal, type FactoryConfigInput, type RunState } from "@factory/shared";
import type { GithubPort } from "../github/port.js";
import type { DriveOutcome } from "../pipeline/driver.js";
import type { ProjectContext } from "../service/project.js";
import type { DriveOptions } from "../service/runs.js";
import { exportSnapshot, importSnapshot } from "../store/snapshot.js";
import { Store, type Run } from "../store/store.js";
import { Scheduler, type DriveFn, type SchedulerEvent, type SchedulerOptions } from "./scheduler.js";
import type { StopRequest } from "./stop.js";

const MINUTE = 60_000;

interface Drive {
  project: string;
  issue: number;
  options: DriveOptions;
  run: Run;
  stop: ReturnType<typeof vi.fn>;
  finish(outcome?: DriveOutcome, state?: RunState): Promise<void>;
  fail(error: Error): Promise<void>;
}

/** A drive that starts or picks up the issue's run, holds its lease, and ends when the test says so. */
function fakeDrive() {
  const drives: Drive[] = [];
  const drive: DriveFn = (ctx, number, options, deps) =>
    new Promise((resolve, reject) => {
      const { store, project } = ctx;
      const existing = store.listRuns({ project_id: project.id }).find((r) => r.issue_number === number && !isTerminal(r.state));
      const run = existing ?? store.createRun({ project_id: project.id, title: `Issue ${number}`, issue_number: number });
      store.acquireLease(run.id, deps.owner, 15 * MINUTE);
      const stop = vi.fn(() => store.releaseLease(run.id, deps.owner));
      deps.onNotice?.({ type: "started", run, issue: store.getIssue(project.id, number)!, stop });
      // Let the scheduler's promise chain run, so a finished drive frees its slot before the next tick.
      const settle = () => new Promise<void>((r) => setTimeout(r, 0));
      drives.push({
        project: project.name,
        issue: number,
        options,
        run,
        stop,
        finish: async (outcome = { kind: "parked", state: "needs_human", reason: "gate" }, state) => {
          // Parked and finished runs move on, as a real drive leaves them.
          const target = state ?? (outcome.kind === "parked" || outcome.kind === "finished" ? outcome.state : undefined);
          if (target) store.writeState(run.id, target);
          store.releaseLease(run.id, deps.owner);
          resolve({ outcome, run: store.getRun(run.id)! });
          await settle();
        },
        fail: async (error) => {
          store.releaseLease(run.id, deps.owner);
          reject(error);
          await settle();
        },
      });
    });
  return { drive, drives, issues: () => drives.map((d) => d.issue) };
}

function project(name: string, config: FactoryConfigInput = { version: 1 }) {
  const store = new Store(":memory:");
  const row = store.upsertProject({ name, repo_path: `/repos/${name}`, github_repo: `acme/${name}` });
  const ctx: ProjectContext = { root: row.repo_path, config: factoryConfigSchema.parse({ version: 1 }), store, project: row };
  const trusted = factoryConfigSchema.parse(config);
  const queue = (...numbers: number[]) => {
    for (const number of numbers) {
      store.upsertIssue(row.id, { number, title: `Issue ${number}`, body: "", state: "open", author: "alice", labels: [], label_colors: {}, url: "u", gh_updated_at: "2026-01-01T00:00:00Z" });
      store.setQueued(row.id, number, true);
    }
  };
  return { name, store, row, ctx, trusted, queue, entry: { path: row.repo_path, name, added_at: "t" } };
}

type Project = ReturnType<typeof project>;

function scheduler(projects: Project[], overrides: Partial<SchedulerOptions> = {}) {
  const fake = fakeDrive();
  let clock = Date.now();
  let stop: StopRequest | undefined;
  const events: SchedulerEvent[] = [];
  const fetched: number[] = [];
  const s = new Scheduler({
    owner: "work-test",
    projects: () => projects.map((p) => p.entry),
    open: (entry) => projects.find((p) => p.entry.path === entry.path)!.ctx,
    trustedConfig: (ctx) => projects.find((p) => p.ctx === ctx)!.trusted,
    fetchIssue: (_ctx, n) => void fetched.push(n),
    // No GitHub: the periodic sync has tests of its own (scheduler.sync.test.ts).
    syncIssues: () => ({ open: 0, closed: 0 }),
    reconcile: () => [],
    github: () => ({ issueComments: () => [], blockedBy: () => new Map(), subIssues: () => new Map(), completion: () => new Map() }) as unknown as GithubPort,
    drive: fake.drive,
    now: () => clock,
    stopRequest: () => stop,
    onEvent: (e) => events.push(e),
    ...overrides,
  });
  return {
    s,
    ...fake,
    events,
    fetched,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
    requestStop: (now = false) => (stop = { at: clock + 1, now }),
  };
}

describe("Scheduler: starting queued issues", () => {
  it("starts queued issues in queue order, and a third when a slot frees", async () => {
    const shop = project("shop");
    shop.queue(7, 3, 9);
    const t = scheduler([shop], { maxRuns: 2 });

    t.s.tick();
    expect(t.issues()).toEqual([7, 3]);
    expect(t.fetched).toEqual([7, 3]);
    expect(t.drives[0]!.options).toEqual({ runId: undefined, retriage: false });

    t.s.tick();
    expect(t.issues()).toEqual([7, 3]);

    await t.drives[0]!.finish();
    t.s.tick();
    expect(t.issues()).toEqual([7, 3, 9]);
    expect(t.events.filter((e) => e.type === "started").map((e) => e.type === "started" && e.recovered)).toEqual([false, false, false]);
  });

  it("holds the project's max_runs, counting runs other processes hold", () => {
    const shop = project("shop", { version: 1, concurrency: { max_runs: 2 } });
    shop.queue(1, 2, 3);
    const elsewhere = shop.store.createRun({ project_id: shop.row.id, title: "x", issue_number: 1 });
    shop.store.acquireLease(elsewhere.id, "cli-42", 15 * MINUTE);
    const t = scheduler([shop]);

    t.s.tick();

    expect(t.issues()).toEqual([2]);
  });

  it("holds the worker's own limit across projects", () => {
    const a = project("a");
    const b = project("b");
    a.queue(1, 2);
    b.queue(5);
    const t = scheduler([a, b], { maxRuns: 2 });

    t.s.tick();

    expect(t.drives).toHaveLength(2);
    expect(t.s.status().running).toHaveLength(2);
  });

  it("starts no more than max_starts_per_day in 24 hours, and none with 0", async () => {
    const shop = project("shop", { version: 1, github: { max_starts_per_day: 2 } });
    const none = project("none", { version: 1, github: { max_starts_per_day: 0 } });
    shop.queue(1, 2, 3);
    none.queue(1);
    const t = scheduler([shop, none]);

    t.s.tick();
    await t.drives[0]!.finish();
    t.s.tick();

    expect(t.drives.map((d) => `${d.project}#${d.issue}`)).toEqual(["shop#1", "shop#2"]);
  });

  it("says once that the start limit holds the queue, and when it lifts, then starts again", async () => {
    const shop = project("shop", { version: 1, github: { max_starts_per_day: 1 } });
    shop.queue(1, 2);
    const t = scheduler([shop]);

    t.s.tick();
    await t.drives[0]!.finish();
    t.s.tick();
    t.s.tick();
    t.s.tick();

    const until = new Date(Date.parse(t.drives[0]!.run.created_at) + 24 * 60 * MINUTE).toISOString();
    const limited = t.events.filter((e) => e.type === "limited");
    expect(limited).toEqual([{ type: "limited", project: "shop", started: 1, max: 1, until }]);
    expect(t.s.status().limited).toEqual([{ project: "shop", started: 1, max: 1, until }]);
    expect(t.issues()).toEqual([1]);

    t.advance(Date.parse(until) - t.now());
    t.s.tick();

    expect(t.events).toContainEqual({ type: "unlimited", project: "shop" });
    expect(t.s.status().limited).toEqual([]);
    expect(t.issues()).toEqual([1, 2]);
  });

  it("stops saying the start limit holds a project once nothing waits to start there", async () => {
    const shop = project("shop", { version: 1, github: { max_starts_per_day: 1 } });
    shop.queue(1, 2);
    const t = scheduler([shop]);
    t.s.tick();
    await t.drives[0]!.finish();
    t.s.tick();
    expect(t.s.status().limited).toHaveLength(1);

    shop.store.setQueued(shop.row.id, 2, false);
    t.s.tick();

    expect(t.s.status().limited).toEqual([]);
    expect(t.events.some((e) => e.type === "unlimited")).toBe(false);

    // Queued again while still at the limit: said again.
    shop.store.setQueued(shop.row.id, 2, true);
    t.s.tick();
    expect(t.events.filter((e) => e.type === "limited")).toHaveLength(2);
  });

  it("says the start limit lifted even while the worker is full", async () => {
    const shop = project("shop", { version: 1, github: { max_starts_per_day: 1 } });
    shop.queue(1, 2);
    const t = scheduler([shop], { maxRuns: 1 });
    t.s.tick();
    await t.drives[0]!.finish();
    t.s.tick();
    const until = t.s.status().limited[0]!.until!;

    // A stopped run from two days ago (outside the window) takes the only slot when it is continued.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t.now() - 48 * 60 * MINUTE);
    shop.queue(3);
    shop.store.writeState(shop.store.createRun({ project_id: shop.row.id, title: "Issue 3", issue_number: 3 }).id, "build");
    vi.useRealTimers();
    t.s.tick();
    expect(t.issues()).toEqual([1, 3]);

    t.advance(Date.parse(until) - t.now());
    t.s.tick();

    expect(t.events).toContainEqual({ type: "unlimited", project: "shop" });
    expect(t.s.status().limited).toEqual([]);
    expect(t.issues()).toEqual([1, 3]);
  });

  it("says nothing about the start limit while under it, or for a run it continues", () => {
    const shop = project("shop", { version: 1, github: { max_starts_per_day: 5 } });
    shop.queue(1);
    const t = scheduler([shop]);

    t.s.tick();

    expect(t.events.some((e) => e.type === "limited" || e.type === "unlimited")).toBe(false);
    expect(t.s.status().limited).toEqual([]);
  });

  it("says the start limit holds the queue with 0 allowed, without a time", () => {
    const none = project("none", { version: 1, github: { max_starts_per_day: 0 } });
    none.queue(1);
    const t = scheduler([none]);

    t.s.tick();
    t.s.tick();

    expect(t.events.filter((e) => e.type === "limited")).toEqual([{ type: "limited", project: "none", started: 0, max: 0, until: undefined }]);
  });

  it("reads the config again once told it changed, rather than waiting for the cache to run out", () => {
    const shop = project("shop", { version: 1, github: { max_starts_per_day: 0 } });
    shop.queue(1);
    const t = scheduler([shop]);

    t.s.tick();
    expect(t.drives).toHaveLength(0);
    shop.trusted = factoryConfigSchema.parse({ version: 1 });
    t.s.tick();
    expect(t.drives).toHaveLength(0);
    t.s.forgetConfig(shop.entry.path);
    t.s.tick();
    expect(t.issues()).toEqual([1]);
  });

  it("starts a p0 issue queued last before older ones, and any priority before none", async () => {
    const shop = project("shop", { version: 1, concurrency: { max_runs: 5 } });
    shop.queue(1, 2, 3, 4);
    shop.store.upsertIssue(shop.row.id, { ...shop.store.getIssue(shop.row.id, 3)!, labels: ["priority:low"] });
    shop.store.upsertIssue(shop.row.id, { ...shop.store.getIssue(shop.row.id, 4)!, labels: ["p0"] });
    const { s, issues, drives } = scheduler([shop], { maxRuns: 1 });
    s.tick();
    expect(issues()).toEqual([4]);
    // Set by hand, it beats the label: #1 now goes before #3, and before #4 had it not started.
    shop.store.setPriority(shop.row.id, 1, 0);
    await drives[0]!.finish();
    s.tick();
    expect(issues()).toEqual([4, 1]);
  });

  it("orders by priority across projects", () => {
    const [shop, blog] = [project("shop"), project("blog")];
    shop.queue(1);
    blog.queue(2);
    blog.store.setPriority(blog.row.id, 2, 1);
    const { s, issues } = scheduler([shop, blog], { maxRuns: 1 });
    s.tick();
    expect(issues()).toEqual([2]);
  });

  /** GitHub links between issues, and what became of the ones they name. */
  function blocked(links: Record<number, number[]>, states: Record<number, "open" | "done" | "dropped">) {
    const github = {
      issueComments: () => [],
      subIssues: () => new Map(),
      blockedBy: (numbers: number[]) => new Map(numbers.map((n) => [n, (links[n] ?? []).map((b) => ({ number: b, state: states[b]! }))])),
      completion: (numbers: number[]) => new Map(numbers.map((n) => [n, states[n]!])),
    } as unknown as GithubPort;
    return { github: () => github, states };
  }
  const POLL_MS = 120_000;

  it("holds an issue whose blocker is open, says so once, and starts it on the tick after the blocker is done", () => {
    const shop = project("shop");
    shop.queue(1, 2);
    const { github, states } = blocked({ 1: [246] }, { 246: "open" });
    const { s, issues, events, advance } = scheduler([shop], { github });
    s.tick();
    s.tick();
    advance(POLL_MS);
    s.tick();
    // #2 was queued later, but nothing holds it.
    expect(issues()).toEqual([2]);
    expect(events.filter((e) => e.type === "waiting")).toEqual([{ type: "waiting", project: "shop", issue: 1, reason: "waiting on #246" }]);

    states[246] = "done";
    advance(POLL_MS);
    s.tick();
    expect(issues()).toEqual([2, 1]);
  });

  it("reads Depends on lines too, and starts as soon as the blocker is closed here, without waiting for the next sync", () => {
    const shop = project("shop");
    shop.queue(1);
    shop.store.upsertIssue(shop.row.id, { ...shop.store.getIssue(shop.row.id, 1)!, number: 9, title: "First" });
    shop.store.upsertIssue(shop.row.id, { ...shop.store.getIssue(shop.row.id, 1)!, body: "**Risk:** low · **Depends on:** #9" });
    const { github, states } = blocked({}, { 9: "open" });
    const { s, issues } = scheduler([shop], { github });
    s.tick();
    expect(issues()).toEqual([]);
    // As when the issue is closed here by reconciling or `factory sync`.
    states[9] = "done";
    shop.store.closeIssue(shop.row.id, 9);
    s.tick();
    expect(issues()).toEqual([1]);
  });

  it("starts a dependent issue on the tick after the run of its blocker merged", async () => {
    const shop = project("shop");
    shop.queue(1, 2);
    const { github, states } = blocked({ 2: [1] }, { 1: "open" });
    const { s, issues, drives } = scheduler([shop], { github });
    s.tick();
    expect(issues()).toEqual([1]);
    states[1] = "done";
    await drives[0]!.finish({ kind: "finished", state: "done" }, "done");
    s.tick();
    expect(issues()).toEqual([1, 2]);
  });

  it("lets an issue go once its blocker is done while the sync keeps failing", () => {
    const shop = project("shop");
    shop.queue(1);
    const { github, states } = blocked({ 1: [246] }, { 246: "open" });
    const { s, issues, advance } = scheduler([shop], { github, syncIssues: () => { throw new Error("too many issues"); } });
    s.tick();
    expect(issues()).toEqual([]);
    states[246] = "done";
    advance(POLL_MS);
    s.tick();
    expect(issues()).toEqual([1]);
  });

  it("holds only the issue GitHub won't say everything about", () => {
    const shop = project("shop");
    shop.queue(1, 2);
    const github = { issueComments: () => [], subIssues: () => new Map(), completion: () => new Map(), blockedBy: (numbers: number[]) => new Map(numbers.map((n) => [n, n === 1 ? "unreadable" : []])) } as unknown as GithubPort;
    const { s, issues, events } = scheduler([shop], { github: () => github });
    s.tick();
    expect(issues()).toEqual([2]);
    expect(events).toContainEqual({ type: "skipped", project: "shop", reason: "could not read what the queued issues depend on: #1: GitHub doesn't show everything it is blocked by" });
  });

  it("asks once per sync about a blocker closed here but still open on GitHub", () => {
    const shop = project("shop");
    shop.queue(1);
    shop.store.upsertIssue(shop.row.id, { ...shop.store.getIssue(shop.row.id, 1)!, number: 9, title: "First" });
    const { github } = blocked({ 1: [9] }, { 9: "open" });
    let asked = 0;
    const counted = { ...github(), blockedBy: (n: number[]) => (asked++, github().blockedBy(n)) } as GithubPort;
    const { s, issues } = scheduler([shop], { github: () => counted });
    s.tick();
    shop.store.closeIssue(shop.row.id, 9);
    for (let i = 0; i < 10; i++) s.tick();
    expect(issues()).toEqual([]);
    expect(asked).toBe(2);
  });

  it("doesn't say an issue waits whose run is going on", () => {
    const shop = project("shop");
    shop.queue(1);
    shop.store.writeState(shop.store.createRun({ project_id: shop.row.id, title: "Issue 1", issue_number: 1 }).id, "build");
    shop.store.setBlockers(shop.row.id, 1, [{ number: 246, source: "github", state: "open" }]);
    const { s, issues, events } = scheduler([shop], { github: blocked({ 1: [246] }, { 246: "open" }).github });
    s.tick();
    expect(issues()).toEqual([1]);
    expect(events.filter((e) => e.type === "waiting")).toEqual([]);
  });

  it("keeps an issue waiting whose blocker was closed without being done, and says why", () => {
    const shop = project("shop");
    shop.queue(1);
    const { github } = blocked({ 1: [246] }, { 246: "dropped" });
    const { s, issues, events } = scheduler([shop], { github });
    s.tick();
    s.tick();
    expect(issues()).toEqual([]);
    expect(events.filter((e) => e.type === "waiting")).toMatchObject([{ reason: "waiting: #246 was closed without being done" }]);
  });

  it("asks again right before a start, so an issue queued between two syncs can't slip past its blocker", () => {
    const shop = project("shop");
    const { github } = blocked({ 1: [246] }, { 246: "open" });
    const { s, issues } = scheduler([shop], { github });
    s.tick();
    shop.queue(1);
    s.tick();
    expect(issues()).toEqual([]);
    expect(shop.store.getIssue(shop.row.id, 1)!.blockers).toMatchObject([{ number: 246 }]);
  });

  it("doesn't start an issue whose blockers it can't read, and doesn't hold a run already going for one", () => {
    const [shop, blog] = [project("shop"), project("blog")];
    shop.queue(1);
    blog.queue(2);
    blog.store.writeState(blog.store.createRun({ project_id: blog.row.id, title: "Issue 2", issue_number: 2 }).id, "build");
    const failing = { issueComments: () => [], subIssues: () => new Map(), blockedBy: () => { throw new Error("no network"); } } as unknown as GithubPort;
    const { s, issues, events } = scheduler([shop, blog], { github: () => failing });
    s.tick();
    expect(issues()).toEqual([2]);
    expect(events).toContainEqual({ type: "skipped", project: "shop", reason: "could not read what the queued issues depend on: no network" });
  });

  it("doesn't start an issue unqueued before its turn, or closed on GitHub", () => {
    const shop = project("shop");
    shop.queue(1, 2, 3);
    shop.store.setQueued(shop.row.id, 1, false);
    const t = scheduler([shop], {
      // What fetchIssue does when GitHub says the issue was closed.
      fetchIssue: (ctx, n) => {
        if (n === 2) ctx.store.upsertIssue(ctx.project.id, { number: 2, title: "Issue 2", body: "", state: "closed", author: "alice", labels: [], label_colors: {}, url: "u", gh_updated_at: "2026-01-02T00:00:00Z" });
      },
    });

    t.s.tick();

    expect(t.issues()).toEqual([3]);
  });

  it("doesn't start an issue again after its run ended, until it is queued again", async () => {
    const shop = project("shop");
    shop.queue(1);
    const t = scheduler([shop]);

    t.s.tick();
    await t.drives[0]!.finish({ kind: "finished", state: "failed" }, "failed");
    t.s.tick();
    expect(t.issues()).toEqual([1]);

    shop.store.setQueued(shop.row.id, 1, false);
    shop.store.setQueued(shop.row.id, 1, true);
    // Queued again after the failed run; the same millisecond would count as before it.
    shop.store.db.prepare("UPDATE issues SET queued_at = ? WHERE number = 1").run(new Date(Date.now() + 1000).toISOString());
    t.s.tick();
    expect(t.issues()).toEqual([1, 1]);
  });

  it("after an import, starts only what the other machine queued and has not run or is not running", () => {
    const laptop = project("shop");
    laptop.queue(1, 2, 3);
    const done = laptop.store.createRun({ project_id: laptop.row.id, title: "Issue 1", issue_number: 1 });
    laptop.store.writeState(done.id, "done");
    const going = laptop.store.createRun({ project_id: laptop.row.id, title: "Issue 2", issue_number: 2 }); // still in intake there
    const desktop = project("shop");
    const carry = () => importSnapshot(desktop.store, desktop.row, JSON.parse(JSON.stringify(exportSnapshot(laptop.store, laptop.row).snapshot)));
    carry();
    const t = scheduler([desktop]);

    t.s.tick();

    // #1 finished on the laptop, #2 is still going there: only #3 is left to do.
    expect(t.issues()).toEqual([3]);

    // Exported again once #2 finished: queued here with its run, so still not started again.
    laptop.store.writeState(going.id, "done");
    carry();
    expect(desktop.store.getIssue(desktop.row.id, 2)?.queued_at).not.toBeNull();
    t.s.tick();
    expect(t.issues()).toEqual([3]);
  });

  it("skips an issue it can't fetch, says why, and leaves it for a while", () => {
    const shop = project("shop");
    shop.queue(1);
    const t = scheduler([shop], {
      fetchIssue: () => {
        throw new Error("gh: HTTP 502\ndetails");
      },
    });

    t.s.tick();
    t.s.tick();

    expect(t.issues()).toEqual([]);
    expect(t.events.filter((e) => e.type === "skipped")).toEqual([{ type: "skipped", project: "shop", issue: 1, reason: "could not fetch it: gh: HTTP 502" }]);
  });

  it("reports a project that doesn't open once, and goes on with the others", () => {
    const shop = project("shop");
    const gone = project("gone");
    shop.queue(1);
    const t = scheduler([gone, shop], {
      open: (entry) => {
        if (entry.name === "gone") throw new Error("The repository /repos/gone no longer exists.");
        return shop.ctx;
      },
    });

    t.s.tick();
    t.s.tick();

    expect(t.issues()).toEqual([1]);
    expect(t.events.filter((e) => e.type === "skipped")).toHaveLength(1);
  });
});

describe("Scheduler: recovery", () => {
  function stuck(p: Project, issue: number, state: RunState, lease?: { owner: string; ttlMs: number }) {
    p.queue(issue);
    const run = p.store.createRun({ project_id: p.row.id, title: `Issue ${issue}`, issue_number: issue });
    p.store.writeState(run.id, state);
    if (lease) p.store.acquireLease(run.id, lease.owner, lease.ttlMs);
    return run;
  }

  it("continues runs updated in the same millisecond by issue number, whichever was created last", () => {
    const shop = project("shop");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const runs = [1, 2].map((issue) => {
        shop.queue(issue);
        vi.advanceTimersByTime(1);
        return shop.store.createRun({ project_id: shop.row.id, title: `Issue ${issue}`, issue_number: issue });
      });
      for (const run of runs) shop.store.writeState(run.id, "build");
    } finally {
      vi.useRealTimers();
    }
    const t = scheduler([shop]);

    t.s.tick();

    expect(t.issues()).toEqual([1, 2]);
  });

  it("continues a run whose worker died once its lease expired, but not one a live worker holds", () => {
    const shop = project("shop");
    const dead = stuck(shop, 1, "build", { owner: "cli-1", ttlMs: -1 });
    stuck(shop, 2, "review", { owner: "cli-2", ttlMs: 15 * MINUTE });
    const t = scheduler([shop]);

    t.s.tick();

    expect(t.drives.map((d) => d.run.id)).toEqual([dead.id]);
    // That exact run, never a new one, and never sent back to triage.
    expect(t.drives[0]!.options).toEqual({ runId: dead.id, retriage: false });
    expect(t.events.find((e) => e.type === "started")).toMatchObject({ recovered: true, issue: 1 });
    // Fetched first, like a new start: an issue closed on GitHub stops being worked on.
    expect(t.fetched).toEqual([1]);
  });

  it("never continues a run started with --unsafe, which was meant for someone watching", () => {
    const shop = project("shop");
    shop.queue(1);
    shop.store.createRun({ project_id: shop.row.id, title: "Issue 1", issue_number: 1, unsafe: true });
    const t = scheduler([shop]);

    t.s.tick();

    expect(t.drives).toEqual([]);
  });

  it("leaves a paused run alone, even after its lease expired, and continues it once unpaused", () => {
    const shop = project("shop");
    const paused = stuck(shop, 1, "gate", { owner: "work-dead", ttlMs: -1 });
    shop.store.setPaused(paused.id, true);
    // The issue is not started afresh either: it has a run that has not ended.
    const t = scheduler([shop]);

    t.s.tick();
    t.advance(60 * MINUTE);
    t.s.tick();
    expect(t.drives).toEqual([]);

    shop.store.setPaused(paused.id, false);
    t.s.tick();

    expect(t.drives[0]!.options).toEqual({ runId: paused.id, retriage: false });
  });

  it("keeps driving its other runs when one is paused, and continues the paused one at the next tick once unpaused", async () => {
    const shop = project("shop");
    const first = stuck(shop, 1, "build");
    stuck(shop, 2, "gate");
    const t = scheduler([shop]);
    t.s.tick();
    expect(t.issues()).toEqual([1, 2]);

    // The drive of #1 stops for the pause; #2's goes on.
    shop.store.setPaused(first.id, true);
    await t.drives[0]!.finish({ kind: "stopped", state: "build", reason: "paused by a human", paused: true });
    t.s.tick();
    expect(t.drives).toHaveLength(2);
    expect(t.events).not.toContainEqual(expect.objectContaining({ type: "failed" }));

    // Not cooled down like a run that stopped on its own: it waits for the unpause, nothing else.
    shop.store.setPaused(first.id, false);
    t.s.tick();
    expect(t.issues()).toEqual([1, 2, 1]);
    expect(t.drives[2]!.options.runId).toBe(first.id);
  });

  it("never picks up a run waiting for a human or for information", () => {
    const shop = project("shop");
    stuck(shop, 1, "needs_human");
    stuck(shop, 2, "needs_info");
    const t = scheduler([shop]);

    t.s.tick();

    expect(t.drives).toEqual([]);
  });

  it("doesn't continue a run whose issue was unqueued", () => {
    const shop = project("shop");
    stuck(shop, 1, "build");
    shop.store.setQueued(shop.row.id, 1, false);
    const t = scheduler([shop]);

    t.s.tick();

    expect(t.drives).toEqual([]);
  });

  it("continues stopped runs before starting new issues", () => {
    const shop = project("shop");
    shop.queue(1);
    stuck(shop, 2, "build");
    const t = scheduler([shop], { maxRuns: 1 });

    t.s.tick();

    expect(t.issues()).toEqual([2]);
    expect(t.drives[0]!.options.runId).toBeDefined();
  });

  it("leaves a run that comes back stopped alone for a while, instead of spinning on it", async () => {
    const shop = project("shop");
    stuck(shop, 1, "build");
    const t = scheduler([shop]);

    t.s.tick();
    await t.drives[0]!.finish({ kind: "stopped", state: "build", reason: "the build stage is not automated yet" });
    t.s.tick();
    expect(t.drives).toHaveLength(1);

    t.advance(31 * MINUTE);
    t.s.tick();
    expect(t.drives).toHaveLength(2);
  });

  it("leaves a run whose drive threw alone for a while, and reports it", async () => {
    const shop = project("shop");
    stuck(shop, 1, "build");
    const t = scheduler([shop]);

    t.s.tick();
    await t.drives[0]!.fail(new Error("boom"));
    t.s.tick();

    expect(t.drives).toHaveLength(1);
    expect(t.events.find((e) => e.type === "failed")).toMatchObject({ issue: 1, error: "boom" });
  });
});

describe("Scheduler: usage limit", () => {
  it("starts nothing until the limit resets, then continues the stopped run first", async () => {
    const shop = project("shop");
    shop.queue(1, 2);
    const t = scheduler([shop], { maxRuns: 1 });
    const resetsAt = new Date(t.now() + 2 * 60 * MINUTE).toISOString();

    t.s.tick();
    await t.drives[0]!.finish({ kind: "rate_limited", resetsAt });
    expect(t.s.status().pausedUntil).toBe(resetsAt);
    expect(t.events).toContainEqual({ type: "paused", until: resetsAt });

    t.advance(119 * MINUTE);
    t.s.tick();
    expect(t.issues()).toEqual([1]);

    t.advance(2 * MINUTE);
    t.s.tick();
    expect(t.events).toContainEqual({ type: "resumed" });
    expect(t.issues()).toEqual([1, 1]);
    expect(t.drives[1]!.run.id).toBe(t.drives[0]!.run.id);
  });

  it("tells the project's notification targets once per pause, however many runs hit the limit", async () => {
    const shop = project("shop", { version: 1, notify: { targets: [{ type: "webhook", url: "https://hooks.example/x" }, { type: "ntfy", url: "https://ntfy.example/t", events: ["merged"] }] } });
    shop.queue(1, 2);
    const sent: { url: string; body: { text: string } }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string) });
      return new Response("", { status: url.includes("hooks") ? 200 : 500 });
    }) as unknown as typeof globalThis.fetch;
    const t = scheduler([shop], { maxRuns: 2, notify: { fetch, env: {} } });
    const resetsAt = new Date(t.now() + 2 * 60 * MINUTE).toISOString();

    t.s.tick();
    await t.drives[0]!.finish({ kind: "rate_limited", resetsAt });
    await t.drives[1]!.finish({ kind: "rate_limited", resetsAt });
    await new Promise((r) => setTimeout(r, 10));

    // The ntfy target listens to merges only.
    expect(sent).toEqual([{ url: "https://hooks.example/x", body: expect.objectContaining({ text: `shop: usage limit reached
Runs wait until ${resetsAt}, then carry on.` }) }]);
  });

  it("says when the usage-limit message could not be sent", async () => {
    const shop = project("shop", { version: 1, notify: { targets: [{ type: "telegram", chat_id: 1 }] } });
    shop.queue(1);
    const t = scheduler([shop], { notify: { fetch: (async () => new Response("")) as unknown as typeof globalThis.fetch, env: {} } });

    t.s.tick();
    await t.drives[0]!.finish({ kind: "rate_limited" });
    await new Promise((r) => setTimeout(r, 10));

    expect(t.events).toContainEqual({ type: "notice", project: "shop", issue: 1, message: "notification to telegram (target 1) failed: FACTORY_TELEGRAM_BOT_TOKEN is not set" });
  });

  it("waits 30 minutes when the agent didn't say when the limit resets", async () => {
    const shop = project("shop");
    shop.queue(1);
    const t = scheduler([shop]);

    t.s.tick();
    await t.drives[0]!.finish({ kind: "rate_limited" });

    expect(t.s.status().pausedUntil).toBe(new Date(t.now() + 30 * MINUTE).toISOString());
    t.advance(29 * MINUTE);
    t.s.tick();
    expect(t.drives).toHaveLength(1);
    t.advance(MINUTE);
    t.s.tick();
    expect(t.drives).toHaveLength(2);
  });
});

describe("Scheduler: errors", () => {
  it("survives a tick that throws, says why, and tries again next time", () => {
    const shop = project("shop");
    shop.queue(1);
    let broken = true;
    const t = scheduler([shop], {
      projects: () => {
        if (broken) throw new Error("The project list is not valid");
        return [shop.entry];
      },
    });

    expect(() => t.s.tick()).not.toThrow();
    expect(t.events).toContainEqual({ type: "error", message: "The project list is not valid" });
    broken = false;
    t.s.tick();
    expect(t.issues()).toEqual([1]);
  });

  it("reports a drive that throws before it starts, and carries on", () => {
    const shop = project("shop");
    shop.queue(1, 2);
    const t = scheduler([shop], {
      drive: () => {
        throw new Error("sync boom");
      },
    });

    expect(() => t.s.tick()).not.toThrow();
    return new Promise<void>((done) =>
      setTimeout(() => {
        expect(t.events.filter((e) => e.type === "failed").map((e) => e.type === "failed" && e.error)).toEqual(["sync boom", "sync boom"]);
        expect(t.s.status().running).toEqual([]);
        done();
      }, 0),
    );
  });
});

describe("Scheduler: stopping", () => {
  it("on a stop request, starts nothing more and finishes when its runs are done", async () => {
    const shop = project("shop");
    shop.queue(1, 2);
    const t = scheduler([shop], { maxRuns: 1, tickMs: 5 });

    const result = t.s.run();
    expect(t.issues()).toEqual([1]);
    t.requestStop();
    t.s.tick();
    expect(t.s.status().stopping).toBe("drain");
    await t.drives[0]!.finish();

    await expect(result).resolves.toBe("drained");
    expect(t.issues()).toEqual([1]);
    expect(t.events).toContainEqual({ type: "stopping", now: false, interrupted: 0 });
  });

  it("on a stop --now request, interrupts its runs and leaves no lease held", async () => {
    const shop = project("shop");
    shop.queue(1, 2);
    const t = scheduler([shop], { tickMs: 5 });

    const result = t.s.run();
    expect(t.issues()).toEqual([1, 2]);
    t.requestStop(true);

    await expect(result).resolves.toBe("interrupted");
    expect(t.drives.map((d) => d.stop.mock.calls.length)).toEqual([1, 1]);
    expect(shop.store.listRuns().map((r) => r.lease_owner)).toEqual([null, null]);
    expect(t.events).toContainEqual({ type: "stopping", now: true, interrupted: 2 });
  });

  it("obeys a stop request made after the given start time, even before it was created", () => {
    const shop = project("shop");
    shop.queue(1);
    const startedAt = Date.now() - MINUTE;
    const t = scheduler([shop], { startedAt, stopRequest: () => ({ at: startedAt + 1, now: false }) });

    t.s.tick();

    expect(t.drives).toEqual([]);
    expect(t.s.status().stopping).toBe("drain");
  });

  it("ignores a stop request from before it started", () => {
    const shop = project("shop");
    shop.queue(1);
    const t = scheduler([shop], { stopRequest: () => ({ at: Date.now() - MINUTE, now: true }) });

    t.s.tick();

    expect(t.issues()).toEqual([1]);
    expect(t.s.status().stopping).toBeUndefined();
  });

  it("stops a run whose drive says it started only after stop --now, as a child process does", () => {
    const shop = project("shop");
    shop.queue(1);
    const stop = vi.fn();
    let start: () => void = () => {};
    const drive: DriveFn = (ctx, number, _options, deps) =>
      new Promise(() => {
        start = () => {
          const run = ctx.store.createRun({ project_id: ctx.project.id, title: "t", issue_number: number });
          deps.onNotice?.({ type: "started", run, issue: ctx.store.getIssue(ctx.project.id, number)!, stop });
        };
      });
    const t = scheduler([shop], { drive });
    t.s.tick();

    expect(t.s.stopNow()).toBe(1);
    expect(stop).not.toHaveBeenCalled();
    start();

    expect(stop).toHaveBeenCalledOnce();
  });

  it("interrupts its runs when the signal aborts", async () => {
    const shop = project("shop");
    shop.queue(1);
    const t = scheduler([shop], { tickMs: 60_000 });
    const controller = new AbortController();

    const result = t.s.run(controller.signal);
    controller.abort();

    await expect(result).resolves.toBe("interrupted");
    expect(t.drives[0]!.stop).toHaveBeenCalledOnce();
  });
});
