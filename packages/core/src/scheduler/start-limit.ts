import { isTerminal } from "@factory/shared";
import { openBlockers, refreshBlockers } from "../github/dependencies.js";
import { refreshHierarchy } from "../github/hierarchy.js";
import type { GithubPort } from "../github/port.js";
import type { Issue, Project, Store } from "../store/store.js";
import { byStartOrder } from "./priority.js";

const DAY_MS = 24 * 60 * 60_000;

/** Where a project stands against `github.max_starts_per_day`. */
export interface StartLimit {
  /** New runs in the last 24 hours, by anyone. Cancelled and rejected ones count: they were started. */
  started: number;
  max: number;
  /**
   * At the limit: when the next new run may start, once enough runs are 24 hours old. Unset with
   * `max` 0, which starts nothing until the setting changes.
   */
  nextStartAt?: string;
}

/**
 * The rolling 24-hour window the scheduler starts new runs within, shared with the front ends that
 * say why queued issues are waiting. A run counts for exactly 24 hours after it was created.
 */
export function startLimit(store: Store, projectId: string, max: number, now: number): StartLimit {
  const since = new Date(now - DAY_MS).toISOString();
  const window = store
    .listRuns({ project_id: projectId })
    .map((r) => r.created_at)
    .filter((created) => created > since)
    .sort();
  const started = window.length;
  if (started < max || max === 0) return { started, max };
  // With the limit lowered below what already started, more than the oldest one must age out.
  return { started, max, nextStartAt: new Date(Date.parse(window[started - max]!) + DAY_MS).toISOString() };
}

export function atStartLimit(limit: StartLimit): boolean {
  return limit.started >= limit.max;
}

/**
 * Queued open issues waiting for a new run, in the order the scheduler starts them. An issue whose
 * run is going on, or that already had its run since it was queued, isn't waiting to start; an epic
 * never does.
 */
export function waitingToStart(store: Store, projectId: string): Issue[] {
  const epics = store.epics(projectId);
  return queuedWithoutRun(store, projectId).filter((i) => !epics.has(i.number));
}

/** As waitingToStart, with those that turned out to be epics after they were queued. */
export function queuedWithoutRun(store: Store, projectId: string): Issue[] {
  const runs = store.listRuns({ project_id: projectId });
  return store
    .listIssues({ project_id: projectId, state: "open", queued: true })
    .filter((i) => !runs.some((r) => r.issue_number === i.number && (r.created_at >= i.queued_at! || !isTerminal(r.state))))
    .sort(byStartOrder);
}

/** Those of them nothing holds back but the limits. */
export function readyToStart(store: Store, projectId: string): Issue[] {
  return waitingToStart(store, projectId).filter((i) => openBlockers(store, projectId, i).length === 0);
}

/** The start limit when it is what keeps queued issues from starting, for a front end to say so. */
export function heldStartLimit(store: Store, projectId: string, max: number, now: number): StartLimit | undefined {
  const limit = startLimit(store, projectId, max, now);
  return atStartLimit(limit) && readyToStart(store, projectId).length > 0 ? limit : undefined;
}

/** What to read about the issues after a sync: parents and sub-issues, and what the queue waits on. What could not be read, for a warning. */
export function refreshIssueLinks(store: Store, project: Project, github: () => GithubPort): string | undefined {
  return [refreshHierarchy(store, project, github), refreshQueueBlockers(store, project, github)].filter(Boolean).join("; ") || undefined;
}

/** refreshBlockers for every issue still waiting to start, after a sync: what could not be read, for a warning. */
export function refreshQueueBlockers(store: Store, project: Project, github: () => GithubPort): string | undefined {
  let problem: string | undefined;
  try {
    const waiting = waitingToStart(store, project.id).map((i) => i.number);
    const failed = waiting.length ? refreshBlockers(store, project, waiting, github()) : [];
    problem = [...failed].map(([n, why]) => `#${n}: ${why}`).join("; ");
  } catch (err) {
    problem = (err as Error).message.split("\n")[0];
  }
  return problem ? `could not read what the queued issues depend on: ${problem}` : undefined;
}
