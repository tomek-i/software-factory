import type { Project, Store } from "../store/store.js";
import type { GithubPort } from "./port.js";

/**
 * Ask GitHub for the parent and sub-issues of every open issue, and store them (`Store.subIssuesOf`,
 * `Store.parentOf`). Never throws: a sync is still good without them, and what was stored before
 * stays. Returns what could not be read, for a warning. `numbers` asks about these issues only.
 */
export function refreshHierarchy(store: Store, project: Project, github: () => Pick<GithubPort, "hierarchy">, numbers?: number[]): string | undefined {
  try {
    const asked = numbers ?? store.listIssues({ project_id: project.id, state: "open" }).map((i) => i.number);
    if (asked.length === 0) return undefined;
    const found = [...github().hierarchy(asked)];
    store.transaction(() => {
      for (const [number, links] of found) if (links !== "unreadable") store.setParent(project.id, number, links.parent);
      // After every parent, as these lists have the order too.
      for (const [number, links] of found) if (links !== "unreadable") store.setSubIssues(project.id, number, links.subIssues);
    });
    const unread = found.flatMap(([number, links]) => (links === "unreadable" ? [`#${number}`] : []));
    return unread.length ? `GitHub doesn't show all sub-issues of ${unread.join(", ")}` : undefined;
  } catch (err) {
    return `could not read the sub-issues: ${(err as Error).message.split("\n")[0]}`;
  }
}
