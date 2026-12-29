import { factoryConfigSchema } from "@factory/shared";
import { describe, expect, it } from "vitest";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import { Store } from "../store/store.js";
import { runNotification, sampleNotification } from "./message.js";
import { notifyEventOf, watchForNotifications } from "./watch.js";

function setup(notify: object = { targets: [{ type: "webhook", url: "https://hooks.example/x", events: ["waiting", "failed", "merged"] }] }) {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "shop", repo_path: "/repos/shop", github_repo: "acme/shop" });
  store.upsertIssue(project.id, { number: 12, title: "Add the feature for @alice", body: "", state: "open", author: "alice", labels: [], label_colors: {}, url: "u", gh_updated_at: "2026-01-01T00:00:00Z" });
  const run = store.createRun({ project_id: project.id, title: "Add the feature", issue_number: 12 });
  const agent = store.startAgentRun({ run_id: run.id, role: "builder", model: "opus", session_id: null, log_dir: "/logs" });
  store.finishAgentRun(agent.id, { status: "ok", cost_usd: 1.25 });
  const config = factoryConfigSchema.parse({ version: 1, notify });
  const events = new FactoryEvents();
  const seen: FactoryEvent[] = [];
  events.on((e) => seen.push(e));
  const bodies: { text: string; event: string }[] = [];
  let status = 200;
  const fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    return new Response("", { status });
  }) as unknown as typeof globalThis.fetch;
  const park = (reason: string, gate: "review" | null = "review") => {
    store.appendEvent(run.id, "review", "needs_human", reason);
    store.writeState(run.id, "needs_human", { waiting_gate: gate });
    events.emit({ type: "run:state", runId: run.id, from: "review", to: "needs_human", reason });
  };
  return { store, project, run, config, events, seen, bodies, fetch, park, fail: (s: number) => (status = s) };
}

describe("runNotification", () => {
  it("says what the run waits for, what it cost so far, and links to it in the web app", () => {
    const { store, project, run, config } = setup({ base_url: "https://laptop.example:4180//", targets: [] });
    store.writeState(run.id, "needs_human", { waiting_gate: "review" });

    const n = runNotification(store, project, config, store.getRun(run.id)!, "waiting", "gate is set to human");

    expect(n).toEqual({
      event: "waiting",
      title: "shop #12 waits for you",
      body: "#12 Add the feature for `@alice`\nAt the review gate: gate is set to human\nCost so far: $1.25",
      link: `https://laptop.example:4180/runs/${project.id}/${run.id}`,
    });
  });

  it("keeps local paths out and shortens a long reason", () => {
    const { store, project, run, config } = setup({ targets: [] });

    const n = runNotification(store, project, config, run, "failed", `error in build: cannot read /repos/shop/src/x.ts ${"and more ".repeat(60)}`);

    expect(n.title).toBe("shop #12 failed");
    expect(n.body).toContain("error in build: cannot read src/x.ts and more");
    expect(n.body.split("\n")[1]!.length).toBeLessThanOrEqual(300);
    expect(n).not.toHaveProperty("link");
  });

  it("names the PR of a merged run", () => {
    const { store, project, run, config } = setup({ targets: [] });
    store.writeState(run.id, "done", { pr_number: 41 });

    expect(runNotification(store, project, config, store.getRun(run.id)!, "merged", "merged").body).toBe("#12 Add the feature for `@alice`\nPR #41\nCost so far: $1.25");
  });

  it("has a test message that links to the web app", () => {
    const { project, config } = setup({ base_url: "https://laptop.example:4180", targets: [] });
    expect(sampleNotification(project, config)).toMatchObject({ event: "waiting", link: "https://laptop.example:4180" });
  });
});

describe("watchForNotifications", () => {
  it("sends one message each time a run stops for a person, fails or merges, and none for other moves", async () => {
    const { store, project, run, config, events, bodies, fetch, park } = setup();
    const notifier = watchForNotifications(store, project, config, events, { fetch, env: {} });

    events.emit({ type: "run:state", runId: run.id, from: "triage", to: "build", reason: "approved" });
    park("gate is set to human");
    // A move that stays waiting is not a new stop.
    events.emit({ type: "run:state", runId: run.id, from: "needs_human", to: "needs_human", reason: "again" });
    store.appendEvent(run.id, "build", "needs_human", "error in build: git push failed");
    events.emit({ type: "run:state", runId: run.id, from: "build", to: "needs_human", reason: "error in build: git push failed" });
    events.emit({ type: "run:state", runId: run.id, from: "merge", to: "learn", reason: "merged PR #41" });
    // Learning after the merge is not a second merge.
    events.emit({ type: "run:state", runId: run.id, from: "learn", to: "done", reason: "lessons recorded" });
    await notifier.close();

    expect(bodies.map((b) => b.event)).toEqual(["waiting", "failed", "merged"]);
    expect(bodies[0]!.text).toContain("At the review gate: gate is set to human");
  });

  it("reports a failed send on the run and carries on", async () => {
    const { store, project, run, config, events, seen, fetch, park, fail } = setup();
    const notifier = watchForNotifications(store, project, config, events, { fetch, env: {} });
    fail(500);

    park("gate is set to human");
    await notifier.close();

    expect(seen).toContainEqual({ type: "info", runId: run.id, message: "notification to webhook (target 1) failed: HTTP 500" });
  });

  it("stops listening once closed", async () => {
    const { store, project, config, events, bodies, fetch, park } = setup();
    const notifier = watchForNotifications(store, project, config, events, { fetch, env: {} });

    await notifier.close();
    park("gate is set to human");

    expect(bodies).toEqual([]);
  });
});

describe("notifyEventOf", () => {
  const move = (from: string, to: string, reason = "") => notifyEventOf({ type: "run:state", runId: "r", from: from as never, to: to as never, reason });

  it("tells a run that went wrong from one waiting at a gate, by the reasons the engine parks it with", () => {
    expect(move("review", "needs_human", "gate is set to human")).toBe("waiting");
    expect(move("review", "needs_human", "review round cap reached (3)")).toBe("waiting");
    expect(move("build", "needs_human", "error in build: spawn git ENOENT")).toBe("failed");
    expect(move("build", "needs_human", "builder agent failed (exit code 1)")).toBe("failed");
    expect(move("refine", "needs_human", "refiner output was rejected twice: missing STATUS")).toBe("failed");
    expect(move("gate", "needs_human", "still failing after round 3: build iteration cap reached (3); the settler did not decide: settler agent failed (exit 1)")).toBe("waiting");
    expect(move("build", "failed", "x")).toBe("failed");
  });

  it("tells a merge once: by the factory (on to learn) or on GitHub (straight to done)", () => {
    expect(move("merge", "learn", "merged PR #41")).toBe("merged");
    expect(move("merge", "done", "PR #41 was merged on GitHub")).toBe("merged");
    expect(move("learn", "done", "lessons recorded")).toBeUndefined();
    expect(move("merge", "cancelled", "PR closed")).toBeUndefined();
    expect(move("triage", "build", "approved")).toBeUndefined();
  });
});
