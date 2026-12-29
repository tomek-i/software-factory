import type { Issue } from "../store/store.js";

/** `p0` (first) to `p3`. */
export type Priority = 0 | 1 | 2 | 3;

const NAMED: Record<string, Priority> = { urgent: 0, high: 1, medium: 2, low: 3 };

/** `p1` or `priority:high`, in any case; undefined for any other text. */
export function parsePriority(text: string): Priority | undefined {
  const level = /^p([0-3])$/i.exec(text.trim())?.[1];
  if (level !== undefined) return Number(level) as Priority;
  const name = /^priority:\s*(urgent|high|medium|low)$/i.exec(text.trim())?.[1];
  return name === undefined ? undefined : NAMED[name.toLowerCase()];
}

/** The priority the issue's labels give it: the most urgent one when several do. */
export function labelPriority(labels: string[]): Priority | undefined {
  return labels.flatMap((l) => parsePriority(l) ?? []).sort((a, b) => a - b)[0];
}

/** The issue's priority: set by hand, else from its labels. */
export function priorityOf(issue: Pick<Issue, "priority" | "labels">): Priority | undefined {
  return issue.priority ?? labelPriority(issue.labels);
}

/** The order queued issues start in: by priority (any before none), then by when they were queued. */
export function byStartOrder(a: Issue, b: Issue): number {
  const rank = (i: Issue) => priorityOf(i) ?? 4;
  const [x, y] = [a.queued_at ?? "", b.queued_at ?? ""];
  return rank(a) - rank(b) || (x < y ? -1 : x > y ? 1 : 0) || (a.queue_seq ?? 0) - (b.queue_seq ?? 0);
}
