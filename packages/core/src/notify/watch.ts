import type { FactoryConfig, RunState } from "@factory/shared";
import type { FactoryEvents } from "../events.js";
import type { Project, Store } from "../store/store.js";
import { pausedNotification, runNotification } from "./message.js";
import { notifyAll, type Notification, type NotifyDeps, type NotifyEvent } from "./notify.js";

const EVENT_OF: Partial<Record<RunState, Exclude<NotifyEvent, "paused">>> = { needs_human: "waiting", failed: "failed", done: "merged" };

export interface RunNotifier {
  /** Tell the targets that runs wait for the usage limit. */
  paused(resetsAt?: string): void;
  /** Wait for the messages still being sent; each send has its own timeout. Then stop listening. */
  close(): Promise<void>;
}

/**
 * Send a message to the project's targets each time a run of this drive stops for a person, fails
 * or merges. Each such move is one event, so a stop is told once. Sending never fails or holds up
 * the run: a failed send is reported on the run as an `info` event, as the CLI and web app show.
 */
export function watchForNotifications(store: Store, project: Project, config: FactoryConfig, events: FactoryEvents, deps: NotifyDeps = {}): RunNotifier {
  const pending = new Set<Promise<void>>();
  const deliver = (notification: Notification, runId?: string) => {
    const sending = notifyAll(config.notify, notification, deps).then((sent) => {
      for (const { target, error } of sent) {
        if (error && runId) events.emit({ type: "info", runId, message: `notification to ${target} failed: ${error}` });
      }
    });
    pending.add(sending);
    void sending.finally(() => pending.delete(sending));
  };
  const off = events.on((event) => {
    if (event.type !== "run:state" || event.from === event.to) return;
    const kind = EVENT_OF[event.to];
    if (!kind) return;
    const run = store.getRun(event.runId);
    if (!run) return;
    try {
      deliver(runNotification(store, project, config, run, kind, event.reason), run.id);
    } catch (err) {
      // Building the message reads run files; a bad one must not break the drive that emitted the event.
      events.emit({ type: "info", runId: run.id, message: `notification not sent: ${(err as Error).message}` });
    }
  });
  return {
    paused: (resetsAt) => deliver(pausedNotification(project, resetsAt)),
    close: async () => {
      off();
      await Promise.all(pending);
    },
  };
}
