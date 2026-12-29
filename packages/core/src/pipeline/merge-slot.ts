import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUSY_LIMIT_MS, held, tryTake, type CheckSlot } from "../gate/slots.js";
import { factoryDataDir } from "../github/attachments.js";
import { projectPathKey } from "../registry.js";
import type { Project } from "../store/store.js";
import { isAlive } from "../util/process.js";
import { pause } from "./shared.js";

/**
 * A project's merge slot: one run at a time re-syncs, is checked and merges, so each is tested on
 * top of everything merged before it. The runs may be driven by different processes, so, like the
 * check slots (`gate/slots.ts`), it is a lease file in the factory's per-user folder, one folder per
 * project. Each waiting run keeps a file `wait-<run>.json` next to it, which holds its place in the
 * order and says what it waits for.
 */

export type MergeSlot = CheckSlot;

export interface MergeSlotOptions {
  /** The project's folder (`mergeSlotDir`). */
  dir: string;
  runId: string;
  issue: number | null;
  /** When the run last reached the merge stage, or was approved there: its place in the order. */
  readyAt: string;
  leaseMs?: number;
  pollMs?: number;
  /** Aborting ends the wait at once, without the slot. */
  signal?: AbortSignal;
  /** Called when it has to wait, and again when the issue it merges after changes. */
  onWait?: (after: number | undefined) => void;
}

/** A run waiting for its project's merge slot. */
interface Waiter {
  runId: string;
  issue: number | null;
  readyAt: string;
}

export interface MergeSlotWait {
  since: string;
  /** The issue of the run right before it in the order. */
  after?: number;
}

// Longer than a check slot's: pushing runs the repo's hooks and blocks the process, which can't renew
// its lease meanwhile. A holder that died is seen by its pid, long before this.
const LEASE_MS = 15 * 60_000;
const POLL_MS = 1_000;
// A waiter touches its file on every look. One not touched for this long is gone, or its process is
// blocked: it loses its place until it looks again, never the slot.
const WAIT_STALE_MS = 60_000;

/** By GitHub repository, so two clones of one on this machine share its slot; by folder without one. */
export function mergeSlotDir(project: Pick<Project, "repo_path" | "github_repo">, env: NodeJS.ProcessEnv = process.env): string {
  const id = project.github_repo?.toLowerCase() ?? projectPathKey(project.repo_path);
  const key = createHash("sha256").update(id).digest("hex").slice(0, 16);
  return join(factoryDataDir(env), "merge-slots", key);
}

/** The order waiting runs merge in, and the only place that decides it: whoever was ready first. */
export function mergeOrder<T extends Pick<Waiter, "runId" | "readyAt">>(waiting: T[]): T[] {
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...waiting].sort((a, b) => compare(a.readyAt, b.readyAt) || compare(a.runId, b.runId));
}

/** Waits for the project's merge slot and takes it, or undefined when `signal` aborted. Release it in a `finally`. */
export async function takeMergeSlot(options: MergeSlotOptions): Promise<MergeSlot | undefined> {
  const { dir, runId, issue, readyAt, signal } = options;
  const leaseMs = options.leaseMs ?? LEASE_MS;
  mkdirSync(dir, { recursive: true });
  const token = `${process.pid}-${randomUUID()}`;
  const file = join(dir, "slot.lock");
  const content = JSON.stringify({ token, pid: process.pid, runId, issue, since: new Date().toISOString() });
  const own = waitFile(dir, runId);
  const since = new Date().toISOString();
  let shown: string | undefined;
  let busySince: number | undefined;
  try {
    for (;;) {
      if (signal?.aborted) return undefined;
      const order = mergeOrder([...waiters(dir).filter((w) => w.runId !== runId), { runId, issue, readyAt }]);
      const ahead = order[order.findIndex((w) => w.runId === runId) - 1];
      if (!ahead) {
        const result = tryTake(file, content, leaseMs);
        if (result === "taken") return held(file, token, leaseMs, shown !== undefined);
        // Windows refuses the file for a moment while it is deleted; for longer it is a permission problem.
        if (result === "held") busySince = undefined;
        else if (Date.now() - (busySince ??= Date.now()) > BUSY_LIMIT_MS) {
          throw new Error(`can't create the merge slot file ${file} (${result}): check that folder's permissions`);
        }
      }
      const after = (ahead ? ahead.issue : holderIssue(file)) ?? undefined;
      const text = JSON.stringify({ runId, issue, readyAt, since, pid: process.pid, ...(after !== undefined ? { after } : {}) });
      const changed = text !== shown;
      quietly(() => (changed ? writeFileSync(own, text) : touch(own, text)));
      if (changed) options.onWait?.(after);
      shown = text;
      await pause(options.pollMs ?? POLL_MS, signal);
    }
  } finally {
    // Must not throw: the slot may just have been taken, and nobody would release it.
    quietly(() => rmSync(own, { force: true }));
  }
}

/** What a run waiting for the project's merge slot waits for, or undefined when it isn't waiting. */
export function mergeSlotWaitOf(dir: string, runId: string): MergeSlotWait | undefined {
  const wait = readWait(waitFile(dir, runId));
  return wait && { since: wait.since, ...(wait.after !== undefined ? { after: wait.after } : {}) };
}

const waitFile = (dir: string, runId: string) => join(dir, `wait-${runId}.json`);

function waiters(dir: string): Waiter[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith("wait-") && name.endsWith(".json"))
    .flatMap((name) => readWait(join(dir, name)) ?? []);
}

/** A live waiter's file; undefined when it is gone, half written, or left by a process that died. */
function readWait(file: string): (Waiter & MergeSlotWait) | undefined {
  try {
    if (Date.now() - statSync(file).mtimeMs > WAIT_STALE_MS) return undefined;
    const wait = JSON.parse(readFileSync(file, "utf8")) as Waiter & MergeSlotWait & { pid: number };
    if (isAlive(wait.pid)) return wait;
    // Its run may never come back to remove it.
    rmSync(file, { force: true });
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * For the wait files only. Windows can refuse one for a moment while it is scanned: that costs the run
 * its place for a look, or leaves a file that goes stale by itself, and is no reason to fail the run.
 */
function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // See above.
  }
}

function touch(file: string, text: string): void {
  const now = new Date();
  try {
    utimesSync(file, now, now);
  } catch {
    writeFileSync(file, text);
  }
}

function holderIssue(file: string): number | undefined {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { issue?: number | null }).issue ?? undefined;
  } catch {
    // Released, or being written, just now.
    return undefined;
  }
}
