import { blockersText, epicNote, openBlockers, priorityOf, waitingToStart, type Issue, type Store } from "@factory/core";

/** An issue's priority and, while it waits to start, what it waits on: "p1, waiting on #246". */
function noteOf(store: Store, issue: Issue, waits: boolean): string {
  const priority = priorityOf(issue);
  return [priority === undefined ? "" : `p${priority}`, epicNote(store, issue) ?? "", waits ? (blockersText(openBlockers(store, issue.project_id, issue)) ?? "") : ""].filter(Boolean).join(", ");
}

/** The notes to print beside issues, by number; those with nothing to say are left out. */
export function queueNotes(store: Store, projectId: string, issues: Issue[]): Map<number, string> {
  const waiting = new Set(waitingToStart(store, projectId).map((i) => i.number));
  return new Map(issues.map((i) => [i.number, noteOf(store, i, waiting.has(i.number))] as const).filter(([, note]) => note));
}

/** The epics whose sub-issues are being built: "Epics: #306 (tracking 4 sub-issues)". */
export function epicLine(store: Store, projectId: string): string | undefined {
  const notes = store
    .listIssues({ project_id: projectId, state: "open" })
    .reverse()
    .flatMap((i) => (epicNote(store, i) ? [`#${i.number} (${epicNote(store, i)})`] : []));
  return notes.length ? `Epics: ${notes.join(", ")}` : undefined;
}

/** The queue in the order it starts, when a priority or a blocker decides it: "Queued: #12 (p0), #15 (waiting on #246)". */
export function queueLine(store: Store, projectId: string): string | undefined {
  const waiting = waitingToStart(store, projectId);
  const notes = queueNotes(store, projectId, waiting);
  if (notes.size === 0) return undefined;
  return `Queued: ${waiting.map((i) => `#${i.number}${notes.has(i.number) ? ` (${notes.get(i.number)})` : ""}`).join(", ")}`;
}
