import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../test/helpers.js";
import { mergeOrder, mergeSlotDir, mergeSlotWaitOf, takeMergeSlot, type MergeSlotOptions } from "./merge-slot.js";

const at = (n: number) => `2026-01-01T00:00:0${n}.000Z`;
const run = (dir: string, issue: number, extra: Partial<MergeSlotOptions> = {}): MergeSlotOptions => ({ dir, runId: `run-${issue}`, issue, readyAt: at(issue), pollMs: 10, ...extra });
/** No process has it: pids are far smaller. */
const DEAD_PID = 2 ** 30;

describe("mergeOrder", () => {
  it("puts whoever was ready first, first, and settles a tie the same way for everyone", () => {
    const [a, b, c] = [{ runId: "a", readyAt: at(2) }, { runId: "b", readyAt: at(1) }, { runId: "c", readyAt: at(1) }];
    expect(mergeOrder([a, c, b])).toEqual([b, c, a]);
    expect(mergeOrder([b, a, c])).toEqual([b, c, a]);
  });
});

describe("takeMergeSlot", () => {
  it("lets waiting runs in one at a time, in the order they were ready, whatever order they asked in", async () => {
    const dir = tempDir();
    const first = (await takeMergeSlot(run(dir, 1)))!;
    const done: number[] = [];
    const take = async (issue: number) => {
      const slot = (await takeMergeSlot(run(dir, issue)))!;
      done.push(issue);
      await new Promise((r) => setTimeout(r, 30));
      slot.release();
    };
    const later = take(3);
    await expect.poll(() => mergeSlotWaitOf(dir, "run-3")).toMatchObject({ after: 1 });
    const sooner = take(2);
    // Each names the run right before it, not only the one merging now.
    await expect.poll(() => mergeSlotWaitOf(dir, "run-3")?.after).toBe(2);
    expect(mergeSlotWaitOf(dir, "run-2")?.after).toBe(1);

    first.release();
    await Promise.all([later, sooner]);

    expect(done).toEqual([2, 3]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("says each run it waits for once, not on every look", async () => {
    const dir = tempDir();
    const holder = (await takeMergeSlot(run(dir, 1)))!;
    const said: (number | undefined)[] = [];
    const taking = takeMergeSlot(run(dir, 2, { onWait: (after) => said.push(after) }));
    await new Promise((r) => setTimeout(r, 80));
    expect(said).toEqual([1]);
    holder.release();
    (await taking)!.release();
  });

  it("does not hold up other projects", async () => {
    const env = { FACTORY_DATA_DIR: tempDir() };
    const [shop, blog] = ["shop", "blog"].map((name) => mergeSlotDir({ repo_path: `/repos/${name}`, github_repo: null }, env)) as [string, string];
    expect(shop).not.toBe(blog);
    expect(mergeSlotDir({ repo_path: "/repos/x/../shop", github_repo: null }, env)).toBe(shop);
    // Two clones of one repository merge into the same branch.
    const clone = (repo_path: string, github_repo: string) => mergeSlotDir({ repo_path, github_repo }, env);
    expect(clone("/a/shop", "acme/shop")).toBe(clone("/b/shop", "Acme/Shop"));
    const a = (await takeMergeSlot(run(shop, 1)))!;
    const b = (await takeMergeSlot(run(blog, 2)))!;
    expect([a.waited, b.waited]).toEqual([false, false]);
    a.release();
    b.release();
  });

  it("takes the slot of a holder whose process died, and of one whose lease ran out", async () => {
    const dir = tempDir();
    const lock = join(dir, "slot.lock");
    writeFileSync(lock, JSON.stringify({ token: "gone", pid: DEAD_PID, issue: 1 }));
    (await takeMergeSlot(run(dir, 2)))!.release();

    writeFileSync(lock, JSON.stringify({ token: "stuck", pid: process.pid, issue: 1 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const slot = (await takeMergeSlot(run(dir, 3, { leaseMs: 30_000 })))!;
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({ runId: "run-3" });
    slot.release();
  });

  it("knows when another run took over its lease, and leaves that run's slot alone", async () => {
    const dir = tempDir();
    const slot = (await takeMergeSlot(run(dir, 1)))!;
    expect(slot.isHeld()).toBe(true);
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(slot.file, old, old);
    const other = (await takeMergeSlot(run(dir, 2)))!;

    expect([slot.isHeld(), other.isHeld()]).toEqual([false, true]);
    slot.release();
    expect(other.isHeld()).toBe(true);
    other.release();
    expect(other.isHeld()).toBe(false);
  });

  it("does not wait behind a run whose process died, or that stopped looking", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const left = (issue: number, pid: number) => writeFileSync(join(dir, `wait-run-${issue}.json`), JSON.stringify({ runId: `run-${issue}`, issue, readyAt: at(issue), since: at(issue), pid }));
    left(1, DEAD_PID);
    left(2, process.pid);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(join(dir, "wait-run-2.json"), old, old);

    const slot = (await takeMergeSlot(run(dir, 3)))!;

    expect(slot.waited).toBe(false);
    expect(mergeSlotWaitOf(dir, "run-1")).toBeUndefined();
    expect(readdirSync(dir)).not.toContain("wait-run-1.json");
    slot.release();
  });

  it("stops waiting at once when aborted, without the slot, and leaves nothing behind", async () => {
    const dir = tempDir();
    const holder = (await takeMergeSlot(run(dir, 1)))!;
    const controller = new AbortController();
    const waiting = takeMergeSlot(run(dir, 2, { signal: controller.signal, pollMs: 60_000 }));
    await expect.poll(() => mergeSlotWaitOf(dir, "run-2")).toBeDefined();

    controller.abort();

    expect(await waiting).toBeUndefined();
    expect(readdirSync(dir)).toEqual(["slot.lock"]);
    holder.release();
  });
});
