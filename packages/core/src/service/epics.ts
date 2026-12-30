import { isTerminal, STAGES } from "@factory/shared";
import { blockersText, openBlockers, refreshBlockers } from "../github/dependencies.js";
import { refreshHierarchy } from "../github/hierarchy.js";
import { fetchIssue, syncIssues } from "../github/issues.js";
import { ghPort } from "../github/port.js";
import type { Priority } from "../scheduler/priority.js";
import { waitingToStart } from "../scheduler/start-limit.js";
import { fetchedFromGithub, type Issue, type Run, type Store } from "../store/store.js";
import { ServiceError } from "./errors.js";
import type { ServiceContext, ServiceDeps } from "./runs.js";

/** An epic is an issue with sub-issues on GitHub. The factory builds those, never the epic itself. */

/** What queueing an epic did. */
export interface QueuedEpic {
  /** Its open sub-issues to build, down through epics inside it, in sub-issue order. */
  issues: Issue[];
  /** Those of them it queued just now; the others were queued already or have a run going on. */
  queued: number[];
}

/**
 * Whether an issue must be read from GitHub before it is queued: one `factory import` queued but
 * GitHub never filled in, or with a factory claim from the file still to settle. Until then its trust
 * would rest on the file.
 */
export function needsFetch(store: Store, issue: Issue): boolean {
  return !fetchedFromGithub(issue) || store.pendingFactoryClaims(issue.project_id, [issue.number]).length > 0;
}

/** The run going on for an issue, parked or paused ones included. */
export function activeRun(store: Store, projectId: string, number: number): Run | undefined {
  return store.listRuns({ project_id: projectId }).find((r) => r.issue_number === number && !isTerminal(r.state));
}

/**
 * Track an epic and queue its open sub-issues. Everything is read from GitHub first, so one that
 * can't be read queues nothing. Sub-issues added later aren't queued until it is queued again.
 */
export function queueEpic(ctx: ServiceContext, epic: number, deps: ServiceDeps): QueuedEpic {
  const { store, project } = ctx;
  // Their text and state as they are now: agents start on them without another look at GitHub.
  try {
    syncIssues(store, project, deps.run);
  } catch (err) {
    throw new ServiceError(`Could not read the sub-issues of #${epic}: ${(err as Error).message}`);
  }
  // A queued issue isn't fetched before this, so it may have been closed since the last sync.
  if (store.getIssue(project.id, epic)!.state !== "open") throw new ServiceError(`Issue #${epic} is closed.`);
  const github = () => deps.github ?? ghPort(project, deps.run);
  const epics: { number: number; by: number | null }[] = [{ number: epic, by: null }];
  const leaves: { number: number; by: number }[] = [];
  const seen = new Set([epic]);
  const walk = (parent: number) => {
    const open = store.subIssuesOf(project.id, parent).filter((s) => s.state === "open");
    // One of them may be an epic since the last sync. If that can't be read, what the sync found counts.
    refreshHierarchy(store, project, github, open.map((s) => s.number));
    for (const { number } of open) {
      if (seen.has(number)) continue;
      seen.add(number);
      const known = store.getIssue(project.id, number);
      if (!known || needsFetch(store, known)) {
        try {
          fetchIssue(store, project, number, deps.run);
        } catch (err) {
          throw new ServiceError(`Could not fetch sub-issue #${number} of #${parent}: ${(err as Error).message}`);
        }
        if (store.getIssue(project.id, number)!.state !== "open") continue;
      }
      if (store.epics(project.id).has(number)) {
        epics.push({ number, by: parent });
        walk(number);
      } else leaves.push({ number, by: parent });
    }
  };
  walk(epic);
  if (leaves.length === 0) throw new ServiceError(`Issue #${epic} is an epic and has no open sub-issues left to build. If it is done, close it on GitHub.`);

  return store.transaction(() => {
    const running = new Set(store.listRuns({ project_id: project.id }).flatMap((r) => (isTerminal(r.state) ? [] : (r.issue_number ?? []))));
    for (const { number, by } of epics) {
      const issue = store.getIssue(project.id, number)!;
      // A run from before it was an epic goes on, which needs its issue queued.
      if (!running.has(number)) store.setQueued(project.id, number, false);
      else if (by === null) store.setQueued(project.id, number, true);
      // Tracked by hand before: unqueueing the outer epic leaves it.
      if (!issue.tracked_at || by === null) store.setQueuedBy(project.id, number, by);
      store.setTracked(project.id, number, true);
    }
    const queued: number[] = [];
    for (const { number, by } of leaves) {
      // Queued while its run goes on, it would get a second one after it.
      if (store.getIssue(project.id, number)!.queued_at || running.has(number)) continue;
      store.setQueued(project.id, number, true);
      store.setQueuedBy(project.id, number, by);
      queued.push(number);
    }
    return { issues: leaves.map(({ number }) => store.getIssue(project.id, number)!), queued };
  });
}

/**
 * Take an issue off the queue. For an epic: also the sub-issues it queued, down through epics inside
 * it, except those with a run going on. One a human queued stays. Returns those sub-issues.
 */
export function unqueueIssue(ctx: ServiceContext, number: number): { issue: Issue; subIssues: number[] } {
  const { store, project } = ctx;
  return store.transaction(() => {
    const subIssues: number[] = [];
    const untrack = (epic: number) => {
      store.setTracked(project.id, epic, false);
      for (const sub of store.issuesQueuedBy(project.id, epic)) {
        if (sub.tracked_at) untrack(sub.number);
        // Still the epic's, so unqueueing it again after the run ended takes this off too.
        if (activeRun(store, project.id, sub.number)) continue;
        store.setQueuedBy(project.id, sub.number, null);
        if (!sub.queued_at) continue;
        store.setQueued(project.id, sub.number, false);
        subIssues.push(sub.number);
      }
    };
    untrack(number);
    store.setQueuedBy(project.id, number, null);
    return { issue: store.setQueued(project.id, number, false), subIssues: subIssues.sort((a, b) => a - b) };
  });
}

/** Set an issue's priority by hand (null: by its labels again); for a tracked epic, also that of the sub-issues it queued. */
export function setIssuePriority(ctx: ServiceContext, number: number, priority: Priority | null): Issue {
  const { store, project } = ctx;
  return store.transaction(() => {
    const seen = new Set<number>();
    const set = (n: number) => {
      if (seen.has(n)) return;
      seen.add(n);
      if (store.setPriority(project.id, n, priority).tracked_at) for (const sub of store.issuesQueuedBy(project.id, n)) set(sub.number);
    };
    set(number);
    return store.getIssue(project.id, number)!;
  });
}

export interface EpicStart {
  /** Can start now, in start order, after those whose run stopped and can continue. */
  ready: Issue[];
  /** Can't, and why. */
  waiting: { issue: Issue; reason: string }[];
}

/** Which of an epic's queued sub-issues can start now, asking GitHub what they depend on. */
export function epicStart(ctx: ServiceContext, issues: Issue[], deps: ServiceDeps): EpicStart {
  const { store, project } = ctx;
  const wanted = new Set(issues.map((i) => i.number));
  const unstarted = waitingToStart(store, project.id).filter((i) => wanted.has(i.number));
  let failed: Map<number, string>;
  try {
    failed = unstarted.length ? refreshBlockers(store, project, unstarted.map((i) => i.number), deps.github ?? ghPort(project, deps.run)) : new Map();
  } catch (err) {
    throw new ServiceError(`Could not read what the sub-issues depend on: ${(err as Error).message.split("\n")[0]}`);
  }
  const ready: Issue[] = [];
  const waiting: EpicStart["waiting"] = [];
  for (const { number } of unstarted) {
    const issue = store.getIssue(project.id, number)!;
    const reason = failed.get(number) ?? blockersText(openBlockers(store, project.id, issue));
    if (reason) waiting.push({ issue, reason });
    else ready.push(issue);
  }
  const listed = new Set(unstarted.map((i) => i.number));
  const runs = store.listRuns({ project_id: project.id });
  const stopped: Issue[] = [];
  for (const issue of issues) {
    if (listed.has(issue.number)) continue;
    const reason = whyNotContinued(issue, runs.find((r) => r.issue_number === issue.number));
    if (reason) waiting.push({ issue, reason });
    else stopped.push(issue);
  }
  return { ready: [...stopped, ...ready], waiting };
}

/** Why `factory run <epic>` leaves a sub-issue that has a run; undefined when its run just stopped and can continue. */
function whyNotContinued(issue: Issue, run: Run | undefined): string | undefined {
  const byHand = `\`factory run ${issue.number}\``;
  if (!run) return `it is not queued any more; start it with ${byHand}`;
  if (isTerminal(run.state)) return `its last run is ${run.state}; try again with ${byHand}`;
  if (run.lease_owner !== null && run.lease_expires_at !== null && run.lease_expires_at > new Date().toISOString()) return "its run is going on already";
  if (!(STAGES as readonly string[]).includes(run.state)) return `its run is ${run.state}; see \`factory show ${run.id}\``;
  if (run.paused_at !== null) return `its run is paused; continue it with ${byHand}`;
  return issue.queued_at === null ? `its run stopped and it is not queued; continue it with ${byHand}` : undefined;
}

/** What to say about an epic in place of its run: "tracking 4 sub-issues". Undefined for any other issue. */
export function epicNote(store: Store, issue: Issue): string | undefined {
  if (issue.tracked_at) {
    const all = store.subIssuesOf(issue.project_id, issue.number);
    if (all.length === 0) return "has no sub-issues any more: queue it again to run it";
    const open = all.filter((s) => s.state === "open").length;
    return open ? `tracking ${open} sub-issue${open === 1 ? "" : "s"}` : "all its sub-issues are closed";
  }
  if (issue.queued_at && store.epics(issue.project_id).has(issue.number)) return "has sub-issues now: queue it again to queue them";
  return undefined;
}
