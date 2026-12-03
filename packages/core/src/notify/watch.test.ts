import { factoryConfigSchema } from "@factory/shared";
import { describe, expect, it } from "vitest";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import { Store } from "../store/store.js";
import { runNotification, sampleNotification } from "./message.js";
import { watchForNotifications } from "./watch.js";

function setup(notify: object = { targets: [{ type: "webhook", url: "https://hooks.example/x", events: ["waiting", "failed", "merged"] }] }) {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "shop", repo_path: "/repos/shop", github_repo: "acme/shop" });
  store.upsertIssue(project.id, { number: 12, title: "Add the feature for @alice", body: "", state: "open", author: "alice", labels: [], url: "u", gh_updated_at: "2026-01-01T00:00:00Z" });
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
    const { store, project, run, config } = setup({ base_url: "https://laptop.example:4180/", targets: [] });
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
    store.writeState(run.id, "failed");
    events.emit({ type: "run:state", runId: run.id, from: "build", to: "failed", reason: "builder crashed" });
    await notifier.close();

    expect(bodies.map((b) => b.event)).toEqual(["waiting", "failed"]);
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

  it("tells the targets about the usage-limit pause, and stops listening once closed", async () => {
    const { store, project, config, events, bodies, fetch, park } = setup();
    const notifier = watchForNotifications(store, project, config, events, { fetch, env: {} });

    notifier.paused("2026-12-03T18:00:00Z");
    await notifier.close();
    park("gate is set to human");

    expect(bodies).toEqual([expect.objectContaining({ event: "paused", text: "shop: usage limit reached\nRuns wait until 2026-12-03T18:00:00Z, then carry on." })]);
  });
});
