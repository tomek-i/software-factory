import { describe, expect, it } from "vitest";
import { Store } from "../store/store.js";
import { refreshSubIssues } from "./hierarchy.js";
import type { Readable, SubIssue } from "./port.js";

function setup() {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "shop", repo_path: "/shop", github_repo: "acme/shop" });
  const issue = (number: number, state: "open" | "closed" = "open") =>
    store.upsertIssue(project.id, { number, title: `Issue ${number}`, body: "", state, author: "alice", labels: [], label_colors: {}, url: "u", gh_updated_at: "2026-01-01T00:00:00Z" });
  const asked: number[][] = [];
  const refresh = (links: Record<number, Readable<SubIssue[]>>) =>
    refreshSubIssues(store, project, () => ({ subIssues: (numbers) => (asked.push([...numbers].sort((a, b) => a - b)), new Map(Object.entries(links).map(([n, subs]) => [Number(n), subs]))) }));
  return { store, id: project.id, project, issue, asked, refresh };
}

const open = (...numbers: number[]): SubIssue[] => numbers.map((number) => ({ number, state: "open" }));

describe("refreshSubIssues", () => {
  it("stores the sub-issues of the open issues in GitHub's order, closed and unsynced ones too", () => {
    const { store, id, issue, asked, refresh } = setup();
    issue(1);
    issue(2);
    issue(3, "closed");
    expect(refresh({ 1: [{ number: 9, state: "closed" }, ...open(2)], 2: [] })).toBeUndefined();
    expect(asked).toEqual([[1, 2]]);
    expect(store.subIssuesOf(id, 1)).toEqual([{ number: 9, state: "closed" }, { number: 2, state: "open" }]);
    expect(store.subIssuesOf(id, 2)).toEqual([]);
    expect(store.parentOf(id, 9)).toBe(1);
    expect(store.parentOf(id, 1)).toBeUndefined();
  });

  it("follows a sub-issue that was removed, reordered or moved to another parent", () => {
    const { store, id, issue, refresh } = setup();
    issue(1);
    issue(2);
    refresh({ 1: open(5, 6, 7), 2: [] });
    // Parent 2 is read first: the old parent's list must not take #7 back.
    refresh({ 1: open(6, 5), 2: open(7) });
    expect(store.subIssuesOf(id, 1)).toEqual(open(6, 5));
    expect(store.subIssuesOf(id, 2)).toEqual(open(7));
    expect(store.parentOf(id, 7)).toBe(2);
    refresh({ 1: open(6, 7), 2: [] });
    expect(store.parentOf(id, 7)).toBe(1);
    expect(store.parentOf(id, 5)).toBeUndefined();
  });

  it("goes by the issue's own state once it is synced", () => {
    const { store, id, issue, refresh } = setup();
    issue(1);
    issue(5);
    refresh({ 1: open(5), 5: [] });
    issue(5, "closed");
    expect(store.subIssuesOf(id, 1)).toEqual([{ number: 5, state: "closed" }]);
  });

  it("keeps what was stored when GitHub can't be read, in part or at all", () => {
    const { store, id, project, issue, refresh } = setup();
    issue(1);
    issue(2);
    refresh({ 1: open(5), 2: open(6) });
    expect(refresh({ 1: "unreadable", 2: open(8) })).toBe("GitHub doesn't show all sub-issues of #1");
    expect(store.subIssuesOf(id, 1)).toEqual(open(5));
    expect(store.subIssuesOf(id, 2)).toEqual(open(8));
    const offline = () => { throw new Error("no network\nmore"); };
    expect(refreshSubIssues(store, project, () => ({ subIssues: offline }))).toBe("could not read the sub-issues: no network");
    // A project without a GitHub repository has no port at all.
    expect(refreshSubIssues(store, project, offline)).toBe("could not read the sub-issues: no network");
    // A GitHub without sub-issues says nothing about any issue.
    expect(refresh({})).toBeUndefined();
    expect(store.subIssuesOf(id, 1)).toEqual(open(5));
  });

  it("asks nothing without open issues, and keeps projects apart", () => {
    const { store, id, issue, asked, refresh } = setup();
    expect(refresh({})).toBeUndefined();
    expect(asked).toEqual([]);
    issue(1);
    refresh({ 1: open(5) });
    const other = store.upsertProject({ name: "blog", repo_path: "/blog", github_repo: "acme/blog" });
    store.setSubIssues(other.id, 2, open(5));
    expect(store.parentOf(id, 5)).toBe(1);
    expect(store.parentOf(other.id, 5)).toBe(2);
    expect(store.subIssuesOf(other.id, 1)).toEqual([]);
  });
});
