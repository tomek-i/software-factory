import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../test/helpers.js";
import { checkSlotWaitOf, GateCancelledError, takeCheckSlot, waitMarker, type CheckSlotOptions } from "./slots.js";

const fast = (dir: string, extra: CheckSlotOptions = {}): CheckSlotOptions => ({ dir, count: 1, leaseMs: 60_000, pollMs: 10, ...extra });
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("takeCheckSlot", () => {
  it("makes a second taker wait until the first gives its slot back", async () => {
    const dir = tempDir();
    const first = await takeCheckSlot(fast(dir));
    expect(first.waited).toBe(false);
    let waits = 0;
    let second: Awaited<ReturnType<typeof takeCheckSlot>> | undefined;
    const taking = takeCheckSlot(fast(dir, { onWait: () => waits++ })).then((slot) => (second = slot));
    await tick(80);
    expect(second).toBeUndefined();
    expect(waits).toBe(1);
    first.release();
    await taking;
    expect(second!.waited).toBe(true);
    second!.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("lets as many takers in at once as there are slots", async () => {
    const dir = tempDir();
    const a = await takeCheckSlot(fast(dir, { count: 2 }));
    const b = await takeCheckSlot(fast(dir, { count: 2 }));
    expect([a.waited, b.waited]).toEqual([false, false]);
    expect(a.file).not.toBe(b.file);
    a.release();
    b.release();
  });

  it("stops waiting at once when cancelled, and leaves nothing behind", async () => {
    const dir = tempDir();
    const holder = await takeCheckSlot(fast(dir));
    const controller = new AbortController();
    const waiting = takeCheckSlot(fast(dir, { signal: controller.signal, pollMs: 60_000 }));
    await tick(20);
    const started = Date.now();
    controller.abort();
    await expect(waiting).rejects.toThrow(GateCancelledError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(readdirSync(dir)).toEqual(["slot-0.lock"]);
    holder.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not wait when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(takeCheckSlot(fast(tempDir(), { signal: controller.signal }))).rejects.toThrow(GateCancelledError);
  });

  it("takes over a slot whose lease ran out", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "slot-0.lock");
    // A live pid (this process), so only the lease can free it.
    writeFileSync(file, JSON.stringify({ token: "old", pid: process.pid }));
    const old = new Date(Date.now() - 120_000);
    utimesSync(file, old, old);
    const slot = await takeCheckSlot(fast(dir));
    expect(slot.waited).toBe(false);
    slot.release();
    expect(existsSync(file)).toBe(false);
  });

  it("renews its lease while it holds the slot", async () => {
    const dir = tempDir();
    const slot = await takeCheckSlot(fast(dir, { leaseMs: 200 }));
    const old = new Date(Date.now() - 120_000);
    utimesSync(slot.file, old, old);
    await tick(150);
    // Renewed, so another taker still waits.
    let got = false;
    const controller = new AbortController();
    const other = takeCheckSlot(fast(dir, { leaseMs: 200, signal: controller.signal })).then((s) => {
      got = true;
      s.release();
    });
    await tick(50);
    expect(got).toBe(false);
    controller.abort();
    await other.catch(() => undefined);
    slot.release();
  });

  it("only removes its own slot", async () => {
    const dir = tempDir();
    const slot = await takeCheckSlot(fast(dir));
    writeFileSync(slot.file, JSON.stringify({ token: "someone-else", pid: process.pid }));
    slot.release();
    expect(existsSync(slot.file)).toBe(true);
  });
});

describe("check slot wait marker", () => {
  it("says since when a run waits, until it is cleared", () => {
    const dir = join(tempDir(), "run");
    const marker = waitMarker(dir);
    expect(checkSlotWaitOf(dir)).toBeUndefined();
    marker.start();
    expect(checkSlotWaitOf(dir)?.since).toMatch(/^\d{4}-/);
    marker.clear();
    expect(checkSlotWaitOf(dir)).toBeUndefined();
  });

  it("ignores a marker its waiter stopped renewing", () => {
    const dir = join(tempDir(), "run");
    waitMarker(dir).start();
    expect(checkSlotWaitOf(dir, Date.now() + 120_000)).toBeUndefined();
  });
});
