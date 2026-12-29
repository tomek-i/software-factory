import { isTerminal, type FactoryConfig, type RunState } from "@factory/shared";
import type { FactoryEvents } from "../events.js";
import type { Run, Store } from "../store/store.js";
import type { GithubPort } from "./port.js";

export interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

/** Status labels the factory writes when `github.status_labels` is on. It never reads them as input. */
export function factoryLabels(prefix: string): LabelSpec[] {
  return [
    { name: prefix, color: "5319e7", description: "Queued in the software factory" },
    { name: `${prefix}:in-progress`, color: "1d76db", description: "The factory is working on this" },
    { name: `${prefix}:needs-info`, color: "fbca04", description: "The factory needs more information to continue" },
    { name: `${prefix}:needs-human`, color: "d93f0b", description: "The factory escalated this to a human" },
    { name: `${prefix}:unsafe`, color: "b60205", description: "Built with hard rules lifted (--unsafe)" },
  ];
}

/** The factory status labels to put on an issue and to take off it, so only one status shows at a time. */
export interface StatusLabels {
  add: string[];
  remove: string[];
}

/**
 * The status labels for a run in `state`: the base label with the one status label, plus `unsafe`
 * while an unsafe run is not finished. A finished run has all of them removed. Only the labels of
 * factoryLabels are named, so an issue's other labels are never touched.
 */
export function statusLabels(state: RunState, unsafe: boolean, prefix: string): StatusLabels {
  const all = factoryLabels(prefix).map((l) => l.name);
  if (isTerminal(state)) return { add: [], remove: all };
  const status = state === "needs_info" ? "needs-info" : state === "needs_human" ? "needs-human" : "in-progress";
  const add = [prefix, `${prefix}:${status}`, ...(unsafe ? [`${prefix}:unsafe`] : [])];
  return { add, remove: all.filter((name) => !add.includes(name)) };
}

/**
 * Best effort: set the run's issue's status labels for the state it is in now, when
 * `github.status_labels` is on in `config` (the trusted one). Labels are output only: nothing reads
 * them back. Returns a warning instead of throwing, so a label never fails a run or an action;
 * undefined when it worked or nothing was to be done.
 */
export function applyStatusLabels(github: () => Pick<GithubPort, "setIssueLabels">, config: FactoryConfig, run: Run): string | undefined {
  if (!config.github.status_labels || run.issue_number === null) return undefined;
  try {
    github().setIssueLabels(run.issue_number, statusLabels(run.state, run.unsafe, config.github.label_prefix));
    return undefined;
  } catch (err) {
    return `status labels of issue #${run.issue_number} not set: ${(err as Error).message.split("\n")[0]}`;
  }
}

/**
 * Set the status labels each time a run of this drive moves. A failure is reported on the run as an
 * `info` event and never reaches the drive. Returns a function that stops listening.
 */
export function watchForStatusLabels(store: Store, github: () => Pick<GithubPort, "setIssueLabels">, config: FactoryConfig, events: FactoryEvents): () => void {
  if (!config.github.status_labels) return () => {};
  return events.on((event) => {
    if (event.type !== "run:state" || event.from === event.to) return;
    const run = store.getRun(event.runId);
    if (!run) return;
    const warning = applyStatusLabels(github, config, run);
    if (warning) events.emit({ type: "info", runId: run.id, message: warning });
  });
}
