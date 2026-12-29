import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { factoryDataDir } from "../github/attachments.js";
import { checkSlotCount } from "../machine.js";
import { takeOverStale } from "../registry.js";
import { isAlive } from "../util/process.js";

/**
 * The quality gate's check slots: how many runs on this machine run their checks at once. Two test
 * suites at once slow each other down until their tests time out, and the runs may be driven by
 * different processes (`factory serve`'s children, a `factory run` in another terminal), so the
 * limit is kept in files in the factory's per-user folder rather than in any one process.
 *
 * A slot is a file `slot-<n>.lock` holding its holder's unique token. The holder renews its lease
 * by touching the file; a slot whose lease ran out, or whose holder's process is gone, is free.
 */

export class GateCancelledError extends Error {}

export interface CheckSlotOptions {
  /** Where the slot files live; `check-slots` in the factory's per-user folder by default. */
  dir?: string;
  /** How many slots there are; the machine setting by default (`checkSlotCount`). */
  count?: number;
  /** How long a slot holds without its holder renewing it. */
  leaseMs?: number;
  /** How often a waiter looks for a free slot. */
  pollMs?: number;
  /** How long every slot file may refuse to be created (EPERM, EACCES, EBUSY) before that is an error, not a wait. */
  busyLimitMs?: number;
  /** Aborting ends the wait at once with GateCancelledError. */
  signal?: AbortSignal;
  /** Named in the slot file, for a person looking at it. */
  runId?: string;
  /** Called once, when no slot is free at the first look. */
  onWait?: () => void;
  /** Called on every look while waiting, after the first. */
  onPoll?: () => void;
}

export interface CheckSlot {
  /** The slot file taken. */
  file: string;
  /** Whether it had to wait for it. */
  waited: boolean;
  /**
   * Whether it is still ours: another process takes a slot whose lease ran out, which happens to a
   * live holder that could not renew it (the machine slept, a command blocked the process).
   */
  isHeld(): boolean;
  /** Gives the slot back; safe to call more than once, and never throws. */
  release(): void;
}

// Checks run for minutes, so the lease is renewed rather than long: a holder that died frees its
// slot a minute later at most, and sooner when its process is seen to be gone.
export const CHECK_SLOT_LEASE_MS = 60_000;
const POLL_MS = 1_000;
// Windows refuses a file for a moment while it is deleted or scanned; far longer is a permission problem.
export const BUSY_LIMIT_MS = 30_000;
// Windows reports a file that is being deleted or scanned as EPERM/EACCES/EBUSY for a moment.
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

export function checkSlotsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(factoryDataDir(env), "check-slots");
}

/** Waits for a free check slot and takes it. Release it in a `finally`. */
export async function takeCheckSlot(options: CheckSlotOptions = {}): Promise<CheckSlot> {
  const dir = options.dir ?? checkSlotsDir();
  const count = options.count ?? checkSlotCount();
  const leaseMs = options.leaseMs ?? CHECK_SLOT_LEASE_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  mkdirSync(dir, { recursive: true });
  const token = `${process.pid}-${randomUUID()}`;
  const content = JSON.stringify({ token, pid: process.pid, runId: options.runId ?? null, since: new Date().toISOString() });

  let waited = false;
  let busySince: number | undefined;
  for (;;) {
    if (options.signal?.aborted) throw new GateCancelledError("quality gate was cancelled");
    const busy: string[] = [];
    for (let n = 0; n < count; n++) {
      const file = join(dir, `slot-${n}.lock`);
      const result = tryTake(file, content, leaseMs);
      if (result === "taken") return held(file, token, leaseMs, waited);
      if (result !== "held") busy.push(result);
    }
    // Only when no slot is held by anyone: then nobody is running checks, and waiting would be forever.
    if (busy.length === count) {
      busySince ??= Date.now();
      if (Date.now() - busySince > (options.busyLimitMs ?? BUSY_LIMIT_MS)) {
        throw new Error(`can't create a check slot file in ${dir} (${[...new Set(busy)].join(", ")}): check that folder's permissions`);
      }
    } else busySince = undefined;
    if (waited) options.onPoll?.();
    else {
      waited = true;
      options.onWait?.();
    }
    await pause(pollMs, options.signal);
  }
}

/** "taken", "held" by someone else, or the error code of a file that could not be created just now. */
export function tryTake(file: string, content: string, leaseMs: number): string {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, content, { flag: "wx" });
      return "taken";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (BUSY.has(code)) return code;
      if (code !== "EEXIST") throw err;
    }
    const current = readSlot(file);
    if (current === undefined) continue;
    if (!isStale(current, leaseMs)) return "held";
    // Atomic: of several waiters that found it stale, only one moves it aside.
    takeOverStale(file, current.content, randomUUID());
  }
  return "held";
}

function readSlot(file: string): { content: string; age: number } | undefined {
  try {
    return { content: readFileSync(file, "utf8"), age: Date.now() - statSync(file).mtimeMs };
  } catch {
    // Released between our attempt and the read.
    return undefined;
  }
}

function isStale(slot: { content: string; age: number }, leaseMs: number): boolean {
  if (slot.age > leaseMs) return true;
  // Only a sign that the holder is gone, never that it is alive: Windows reuses pids.
  const pid = pidOf(slot.content);
  return pid !== undefined && pid !== process.pid && !isAlive(pid);
}

function pidOf(content: string): number | undefined {
  try {
    const pid = (JSON.parse(content) as { pid?: unknown }).pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    // Being written just now.
    return undefined;
  }
}

function tokenOf(file: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { token?: string }).token;
  } catch {
    return undefined;
  }
}

/** Renews the lease until it is released. Also holds a project's merge slot (`pipeline/merge-slot.ts`), as `tryTake` takes it. */
export function held(file: string, token: string, leaseMs: number, waited: boolean): CheckSlot {
  const renew = setInterval(
    () => {
      // Only our own slot: one taken over after a stall belongs to someone else now.
      if (tokenOf(file) !== token) return;
      const now = new Date();
      try {
        utimesSync(file, now, now);
      } catch {
        // Busy for a moment; the next beat renews it.
      }
    },
    Math.max(10, Math.floor(leaseMs / 4)),
  );
  renew.unref();
  let released = false;
  return {
    file,
    waited,
    isHeld: () => !released && tokenOf(file) === token,
    release() {
      if (released) return;
      released = true;
      clearInterval(renew);
      removeOwn(file, token, RELEASE_TRIES);
    },
  };
}

const RELEASE_TRIES = 50;
const RELEASE_RETRY_MS = 200;

/**
 * Windows can refuse the file for a moment while it is scanned. Left there, it would keep everyone
 * waiting until the lease runs out, so it is tried again for a while; the work itself is done, so
 * failing is no reason to fail the run.
 */
function removeOwn(file: string, token: string, tries: number): void {
  try {
    if ((JSON.parse(readFileSync(file, "utf8")) as { token?: string }).token === token) rmSync(file, { force: true });
  } catch (err) {
    // Gone, or another process is writing its own: not ours any more.
    if (!BUSY.has((err as NodeJS.ErrnoException).code ?? "") || tries <= 1) return;
    setTimeout(() => removeOwn(file, token, tries - 1), RELEASE_RETRY_MS).unref();
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      done();
      reject(new GateCancelledError("quality gate was cancelled"));
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The marker a run waiting for a check slot keeps in its run folder, for `factory status` and the web app. */
export const CHECK_SLOT_WAIT_FILE = "check-slot-wait.json";
// The waiter touches its marker on every look; one not touched for this long was left by a process that died.
const WAIT_MARKER_STALE_MS = 30_000;

/** Since when the run whose folder this is has been waiting for a check slot, or undefined. */
export function checkSlotWaitOf(runDir: string, now = Date.now()): { since: string } | undefined {
  const file = join(runDir, CHECK_SLOT_WAIT_FILE);
  try {
    if (now - statSync(file).mtimeMs > WAIT_MARKER_STALE_MS) return undefined;
    const since = (JSON.parse(readFileSync(file, "utf8")) as { since?: unknown }).since;
    return typeof since === "string" ? { since } : undefined;
  } catch {
    return undefined;
  }
}

/** Writes, renews and removes a run's wait marker; none of it may fail the gate. */
export function waitMarker(runDir: string): { start(): void; touch(): void; clear(): void } {
  const file = join(runDir, CHECK_SLOT_WAIT_FILE);
  const quietly = (fn: () => void) => {
    try {
      fn();
    } catch {
      // Only for display.
    }
  };
  return {
    start: () =>
      quietly(() => {
        mkdirSync(runDir, { recursive: true });
        writeFileSync(file, JSON.stringify({ since: new Date().toISOString(), pid: process.pid }));
      }),
    touch: () =>
      quietly(() => {
        const now = new Date();
        utimesSync(file, now, now);
      }),
    clear: () => quietly(() => rmSync(file, { force: true })),
  };
}
