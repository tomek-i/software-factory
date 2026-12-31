import type { BacklogIssue } from "./api";

/** One row of the Backlog table: an issue, and how deep under its epics it sits. */
export interface BacklogRow {
  issue: BacklogIssue;
  depth: number;
  /** Set on an epic with sub-issues to list; `forced` when the label filter opened it. */
  toggle?: { open: boolean; forced: boolean };
}

/**
 * The backlog as rows, each epic followed by its sub-issues in GitHub's order. Every issue appears
 * once at most: one whose epic isn't listed, or that is linked in a circle, is at the top level.
 * With a `label`, an epic that carries it keeps all its sub-issues, and one that doesn't stays only
 * for those that do. An epic in `closed` hides its sub-issues, unless one of them carries the label.
 */
export function backlogRows(issues: BacklogIssue[], label: string, closed: ReadonlySet<number>): BacklogRow[] {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  const parentOf = (issue: BacklogIssue) => (issue.parent === undefined ? undefined : byNumber.get(issue.parent));

  const inCircle = (issue: BacklogIssue) => {
    const seen = new Set<number>();
    for (let up = parentOf(issue); up && !seen.has(up.number); up = parentOf(up)) {
      if (up === issue) return true;
      seen.add(up.number);
    }
    return false;
  };

  const top: BacklogIssue[] = [];
  const children = new Map<number, BacklogIssue[]>();
  for (const issue of issues) {
    const parent = parentOf(issue);
    if (!parent || inCircle(issue)) top.push(issue);
    else children.set(parent.number, [...(children.get(parent.number) ?? []), issue]);
  }
  for (const [number, subs] of children) {
    const order = byNumber.get(number)!.subIssues?.numbers ?? [];
    subs.sort((a, b) => order.indexOf(a.number) - order.indexOf(b.number));
  }

  const labelled = (issue: BacklogIssue) => label !== "" && issue.labels.some((l) => l.name === label);
  const holdsLabelled = (issue: BacklogIssue): boolean => (children.get(issue.number) ?? []).some((sub) => labelled(sub) || holdsLabelled(sub));

  const rows: BacklogRow[] = [];
  const add = (issue: BacklogIssue, depth: number, all: boolean) => {
    const forced = holdsLabelled(issue);
    const keepAll = all || labelled(issue);
    if (!keepAll && !forced) return;
    const subs = children.get(issue.number) ?? [];
    const open = forced || !closed.has(issue.number);
    rows.push({ issue, depth, ...(subs.length > 0 ? { toggle: { open, forced } } : {}) });
    if (open) for (const sub of subs) add(sub, depth + 1, keepAll);
  };
  for (const issue of top) add(issue, 0, label === "");
  return rows;
}
