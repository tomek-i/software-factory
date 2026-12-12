import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { factoryConfigSchema } from "@factory/shared";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../test/helpers.js";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import type { DriveNotice } from "../service/runs.js";
import { Store } from "../store/store.js";
import { childDrive } from "./child-drive.js";

/**
 * A stand-in for `factory drive-run`: it speaks the IPC protocol the way FAKE_MODE says, and gets
 * the run id from its arguments. `stop` waits to be told to stop, `ignore` ignores it, `crash`
 * dies after starting.
 */
const FAKE_CHILD = String.raw`
const args = process.argv.slice(2);
const runId = args[args.indexOf("--run") + 1];
const mode = process.env.FAKE_MODE;
const run = { id: runId, state: "build" };
process.send({ type: "started", run });
process.send({ type: "notice", notice: { type: "no_checks" } });
process.send({ type: "event", event: { type: "info", runId, message: "args " + args.join(" ") } });
if (mode === "done") {
  process.send({ type: "result", outcome: { kind: "parked", state: "needs_human", reason: "review" }, runId });
  process.disconnect();
} else if (mode === "stop") {
  process.on("message", (m) => {
    if (m.type !== "stop") return;
    process.send({ type: "result", outcome: { kind: "stopped", state: "build", reason: "stopped" }, runId });
    process.disconnect();
  });
} else if (mode === "ignore") {
  // Deaf to the stop and to SIGTERM alike, as a child stuck in a long check would be.
  process.on("message", () => {});
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else if (mode === "crash") {
  console.error("boom: the store is locked");
  process.exit(3);
}
`;

function setup(mode: "done" | "stop" | "ignore" | "crash") {
  const dir = tempDir();
  const entry = join(dir, "fake-drive.cjs");
  writeFileSync(entry, FAKE_CHILD);
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "demo", repo_path: dir });
  store.upsertIssue(project.id, { number: 7, title: "t", body: "", state: "open", author: "alice", labels: [], label_colors: {}, url: "u", gh_updated_at: "2026-01-01T00:00:00Z" });
  const run = store.createRun({ project_id: project.id, title: "t", issue_number: 7 });
  store.acquireLease(run.id, "serve-1", 60_000);
  const ctx = { root: dir, config: factoryConfigSchema.parse({ version: 1 }), store, project };
  const events = new FactoryEvents();
  const seen: FactoryEvent[] = [];
  events.on((e) => seen.push(e));
  const notices: DriveNotice[] = [];
  const drive = childDrive({ entry, execArgv: [], graceMs: 500 });
  const driving = () =>
    drive(ctx, 7, { runId: run.id, retriage: false }, { owner: "serve-1", env: { ...process.env, FAKE_MODE: mode }, events, onNotice: (n) => notices.push(n) });
  return { store, run, seen, notices, driving };
}

describe("childDrive", () => {
  it("relays the child's events and notices, and resolves with its outcome and the run from the store", async () => {
    const { run, seen, notices, driving } = setup("done");

    const driven = await driving();

    expect(driven.outcome).toEqual({ kind: "parked", state: "needs_human", reason: "review" });
    expect(driven.run.id).toBe(run.id);
    expect(notices.map((n) => n.type)).toEqual(["started", "no_checks"]);
    expect(notices[0]).toMatchObject({ type: "started", issue: { number: 7 } });
    // The child is told which run, for which issue and repository, under the scheduler's lease owner.
    expect(seen).toEqual([{ type: "info", runId: run.id, message: expect.stringContaining(`--issue 7 --owner serve-1 --run ${run.id}`) }]);
  });

  it("asks the child to stop through the started notice's stop", async () => {
    const { notices, driving } = setup("stop");
    const driven = driving();
    await waitFor(() => notices.length > 0);

    const started = notices[0] as Extract<DriveNotice, { type: "started" }>;
    started.stop();

    expect((await driven).outcome).toMatchObject({ kind: "stopped" });
  });

  it("kills a child that does not stop in time and gives its run back", async () => {
    const { store, run, notices, driving } = setup("ignore");
    const agent = store.startAgentRun({ run_id: run.id, role: "builder", model: "opus", session_id: null, log_dir: "/logs" });
    const driven = driving();
    await waitFor(() => notices.length > 0);

    (notices[0] as Extract<DriveNotice, { type: "started" }>).stop();

    await expect(driven).rejects.toThrow(/was killed|exited with code/);
    expect(store.getRun(run.id)!.lease_owner).toBeNull();
    expect(store.getAgentRun(agent.id)!.status).toBe("cancelled");
  }, 20_000);

  it("leaves a run alone that someone else holds by the time a child dies", async () => {
    const { store, run, driving } = setup("crash");
    store.releaseLease(run.id, "serve-1");
    store.acquireLease(run.id, "laptop-run", 60_000);
    const theirs = store.startAgentRun({ run_id: run.id, role: "builder", model: "opus", session_id: null, log_dir: "/logs" });

    await expect(driving()).rejects.toThrow(/exited with code 3/);

    expect(store.getRun(run.id)!.lease_owner).toBe("laptop-run");
    expect(store.getAgentRun(theirs.id)!.status).toBe("running");
  });

  it("rejects with the child's last words when it dies without an outcome, and gives the run back", async () => {
    const { store, run, driving } = setup("crash");

    await expect(driving()).rejects.toThrow(/exited with code 3 before it finished: boom: the store is locked/);
    expect(store.getRun(run.id)!.lease_owner).toBeNull();
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}
