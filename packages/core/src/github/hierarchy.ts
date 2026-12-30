import type { Project, Store } from "../store/store.js";
import type { GithubPort } from "./port.js";

/**
 * Ask GitHub for the sub-issues of every open issue, and store them (`Store.subIssuesOf`). Never
 * throws: a sync is still good without them, and what was stored before stays. Returns what could
 * not be read, for a warning.
 */
export function refreshSubIssues(store: Store, project: Project, github: () => Pick<GithubPort, "subIssues">): string | undefined {
  try {
    const open = store.listIssues({ project_id: project.id, state: "open" }).map((i) => i.number);
    if (open.length === 0) return undefined;
    const found = github().subIssues(open);
    const unread: string[] = [];
    store.transaction(() => {
      for (const [parent, subIssues] of found) {
        if (subIssues === "unreadable") unread.push(`#${parent}`);
        else store.setSubIssues(project.id, parent, subIssues);
      }
    });
    return unread.length ? `GitHub doesn't show all sub-issues of ${unread.join(", ")}` : undefined;
  } catch (err) {
    return `could not read the sub-issues: ${(err as Error).message.split("\n")[0]}`;
  }
}
