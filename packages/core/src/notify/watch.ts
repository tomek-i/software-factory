import type { FactoryConfig } from "@factory/shared";
import type { FactoryEvent, FactoryEvents } from "../events.js";
import type { Project, Store } from "../store/store.js";
import { runNotification } from "./message.js";
import { notifyAll, type NotifyDeps, type NotifyEvent } from "./notify.js";

export interface RunNotifier {
  /** Wait for the messages still being sent; each send has its own timeout. Then stop listening. */
  close(): Promise<void>;
}

/**
 * What a move means to a person. A run that went wrong is parked for a human, not failed, so a
 * failure is told by the reasons the engine gives it: an error in a stage (driver.ts onError), or
 * an agent that failed or kept writing a broken output file (troubleReason in stages/context.ts).
 * A settler that failed is none: the run stopped at its loop's cap, as it would have without one.
 * The PR is merged when the run moves on to learn, or to done when it was merged on GitHub.
 */
export function notifyEventOf(event: Extract<FactoryEvent, { type: "run:state" }>): Exclude<NotifyEvent, "paused"> | undefined {
  if (event.from === event.to) return undefined;
  if (event.to === "failed") return "failed";
  if (event.to === "needs_human") return /^error in |agent failed \(|output was rejected twice/.test(event.reason.split("; the settler ")[0]!) ? "failed" : "waiting";
  if (event.to === "learn" || (event.to === "done" && event.from !== "learn")) return "merged";
  return undefined;
}

/**
 * Send a message to the project's targets each time a run of this drive stops for a person, fails
 * or merges. Each such move is one event, so a stop is told once. Sending never fails or holds up
 * the run: a failed send is reported on the run as an `info` event, as the CLI and web app show.
 */
export function watchForNotifications(store: Store, project: Project, config: FactoryConfig, events: FactoryEvents, deps: NotifyDeps = {}): RunNotifier {
  const pending = new Set<Promise<void>>();
  const off = events.on((event) => {
    if (event.type !== "run:state") return;
    const kind = notifyEventOf(event);
    if (!kind) return;
    const run = store.getRun(event.runId);
    if (!run) return;
    try {
      const sending = notifyAll(config.notify, runNotification(store, project, config, run, kind, event.reason), deps)
        .then((sent) => {
          for (const { target, error } of sent) {
            if (error) events.emit({ type: "info", runId: run.id, message: `notification to ${target} failed: ${error}` });
          }
        })
        // A listener of that info event throwing must not reach the drive through close().
        .catch(() => {});
      pending.add(sending);
      void sending.finally(() => pending.delete(sending));
    } catch (err) {
      // Building the message reads run files; a bad one must not break the drive that emitted the event.
      events.emit({ type: "info", runId: run.id, message: `notification not sent: ${(err as Error).message}` });
    }
  });
  return {
    close: async () => {
      off();
      await Promise.all(pending);
    },
  };
}
