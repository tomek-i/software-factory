import { fork } from "node:child_process";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import type { DriveOutcome } from "../pipeline/driver.js";
import type { ProjectContext } from "../service/project.js";
import { driveIssue, releaseRun, type DriveNotice } from "../service/runs.js";
import type { Run } from "../store/store.js";
import { killTree } from "../util/process.js";
import type { DriveFn } from "./scheduler.js";

/**
 * `factory serve` drives each run in a child process, so the server's own event loop is never held
 * by a run's synchronous work (git, gh, the quality gate) and the web app stays responsive.
 * The child is the CLI's hidden `drive-run` command; the two talk over Node's IPC channel.
 */

/** What the child tells the parent. */
export type ChildMessage =
  | { type: "event"; event: FactoryEvent }
  | { type: "started"; run: Run }
  | { type: "notice"; notice: Exclude<DriveNotice, { type: "started" }> }
  | { type: "result"; outcome: DriveOutcome; runId: string }
  | { type: "error"; message: string };

/** What the parent tells the child. */
export type ParentMessage = { type: "stop" };

/** How long a child asked to stop gets to give its run back before it is killed. */
export const STOP_GRACE_MS = 10_000;

export interface ChildDriveOptions {
  /** The CLI's entry file, run with the `drive-run` command. */
  entry: string;
  /** Node flags for the child; the parent's own (`process.execArgv`) by default, so a dev loader carries over. */
  execArgv?: string[];
  graceMs?: number;
}

/**
 * A `DriveFn` that drives the run in a child process. The child opens the project itself and uses
 * the real GitHub and git (a `deps.run` or `deps.github` for tests does not cross over), the
 * scheduler's lease owner, and never re-triages, as the scheduler asks.
 */
export function childDrive(options: ChildDriveOptions): DriveFn {
  return (ctx, number, driveOptions, deps) =>
    new Promise((resolve, reject) => {
      const { store, project } = ctx;
      const args = ["drive-run", "--repo", project.repo_path, "--issue", String(number), "--owner", deps.owner];
      if (driveOptions.runId) args.push("--run", driveOptions.runId);
      const child = fork(options.entry, args, {
        ...(options.execArgv ? { execArgv: options.execArgv } : {}),
        env: deps.env ?? process.env,
        // Its stdout carries nothing the parent needs; stderr is kept for when it dies without a word.
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        windowsHide: true,
      });
      let runId = driveOptions.runId;
      let result: Extract<ChildMessage, { type: "result" }> | undefined;
      let error: string | undefined;
      let stderr = "";
      let killTimer: NodeJS.Timeout | undefined;
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });

      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null || killTimer) return;
        try {
          child.send({ type: "stop" } satisfies ParentMessage);
        } catch {
          // The channel is already closed: the exit handler cleans up.
        }
        killTimer = setTimeout(() => {
          if (child.pid) killTree(child.pid);
          // killTree only sends SIGTERM off Windows, and a stuck child may not act on it.
          if (process.platform !== "win32") child.kill("SIGKILL");
        }, options.graceMs ?? STOP_GRACE_MS);
        killTimer.unref();
      };

      child.on("message", (raw: unknown) => {
        const message = raw as ChildMessage;
        switch (message.type) {
          case "event":
            deps.events?.emit(message.event);
            break;
          case "started": {
            runId = message.run.id;
            const issue = store.getIssue(project.id, number)!;
            deps.onNotice?.({ type: "started", run: message.run, issue, stop });
            break;
          }
          case "notice":
            deps.onNotice?.(message.notice);
            break;
          case "result":
            result = message;
            break;
          case "error":
            error = message.message;
            break;
        }
      });
      child.on("error", (err) => {
        error ??= err.message;
      });
      // "close", not "exit": by then the channel has delivered every message the child sent.
      child.on("close", (code, signal) => {
        clearTimeout(killTimer);
        if (result) {
          resolve({ outcome: result.outcome, run: store.getRun(result.runId)! });
          return;
        }
        // Killed or crashed before it gave the run back: its agents may still run, and its lease would
        // hold the run for the lease's whole life. Only while the lease is still ours: a child that
        // gave it back may have let someone else take the run, with agents of their own.
        if (runId && store.getRun(runId)?.lease_owner === deps.owner) releaseRun(store, runId, deps.owner);
        const how = signal ? `was killed (${signal})` : `exited with code ${code}`;
        const detail = stderr.trim().split("\n").slice(-3).join(" | ");
        reject(new Error(error ?? `the process driving the run ${how} before it finished${detail ? `: ${detail}` : ""}`));
      });
    });
}

/**
 * The child's side (`factory drive-run`): drive the run, reporting to the parent over IPC. A stop
 * from the parent, the parent going away, or Ctrl+C gives the run back, as `stop` does in-process.
 */
export async function driveAsChild(ctx: ProjectContext, request: { issue: number; runId?: string; owner: string }): Promise<void> {
  // Resolves once the message is written, so the result is not lost when the channel closes after it.
  const send = (message: ChildMessage) =>
    new Promise<void>((resolve) => {
      if (!process.connected || !process.send) return resolve();
      process.send(message, undefined, {}, () => resolve());
    });
  // The handlers are set up right before driveIssue, which runs without yielding until its started
  // notice, so a stop can only arrive once `stop` is known.
  let stop: (() => void) | undefined;
  let stopping = false;
  const onStop = () => {
    if (stopping) return;
    stopping = true;
    stop?.();
  };
  // A second Ctrl+C (or SIGTERM) means now: the run was already given back by the first.
  const onSignal = () => {
    if (stopping) process.exit(130);
    onStop();
  };
  const onMessage = (raw: unknown) => {
    if ((raw as ParentMessage | undefined)?.type === "stop") onStop();
  };
  // The parent went away while this process was starting up: nobody would stop or hear the run.
  if (!process.connected) return;
  process.on("message", onMessage);
  process.on("disconnect", onStop);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const events = new FactoryEvents();
  events.on((event) => void send({ type: "event", event }));
  try {
    const { outcome, run } = await driveIssue(
      ctx,
      request.issue,
      { runId: request.runId, retriage: false },
      {
        owner: request.owner,
        events,
        onNotice: (notice) => {
          if (notice.type !== "started") return void send({ type: "notice", notice });
          stop = notice.stop;
          void send({ type: "started", run: notice.run });
        },
      },
    );
    await send({ type: "result", outcome, runId: run.id });
  } catch (err) {
    await send({ type: "error", message: (err as Error).message ?? String(err) });
    process.exitCode = 1;
  } finally {
    process.off("message", onMessage);
    process.off("disconnect", onStop);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    // The open channel would keep the process alive.
    if (process.connected) process.disconnect?.();
  }
}
