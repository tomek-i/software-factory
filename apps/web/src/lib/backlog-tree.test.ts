import { describe, expect, it } from "vitest";
import type { BacklogIssue } from "./api";
import { backlogRows } from "./backlog-tree";

const issue = (number: number, patch: { parent?: number; subs?: number[]; labels?: string[] } = {}): BacklogIssue => ({
  number,
  title: `Issue ${number}`,
  author: "alice",
  url: "",
  labels: (patch.labels ?? []).map((name) => ({ name, color: null })),
  queued: false,
  position: null,
  priority: null,
  labelPriority: null,
  priorityByHand: false,
  trusted: true,
  run: null,
  ...(patch.parent === undefined ? {} : { parent: patch.parent }),
  ...(patch.subs ? { subIssues: { numbers: patch.subs, closed: 0, total: patch.subs.length } } : {}),
});

/** Each row as its number, indented by a dot per level, with v or > on one that opens. */
const drawn = (issues: BacklogIssue[], label = "", closed: number[] = []) =>
  backlogRows(issues, label, new Set(closed)).map((r) => `${".".repeat(r.depth)}${r.issue.number}${r.toggle ? (r.toggle.open ? "v" : ">") : ""}`);

describe("backlogRows", () => {
  it("lists sub-issues once, under their epic, in sub-issue order, and keeps the top level's order", () => {
    expect(drawn([issue(9), issue(8, { parent: 5 }), issue(7, { parent: 5 }), issue(5, { subs: [7, 8] }), issue(1)])).toEqual(["9", "5v", ".7", ".8", "1"]);
  });

  it("nests an epic inside an epic", () => {
    const issues = [issue(4, { parent: 3 }), issue(3, { parent: 1, subs: [4] }), issue(2, { parent: 1 }), issue(1, { subs: [2, 3] })];
    expect(drawn(issues)).toEqual(["1v", ".2", ".3v", "..4"]);
    expect(drawn(issues, "", [3])).toEqual(["1v", ".2", ".3>"]);
    expect(drawn(issues, "", [1])).toEqual(["1>"]);
  });

  it("puts a sub-issue whose epic isn't listed at the top level", () => {
    expect(drawn([issue(3, { parent: 99 }), issue(2)])).toEqual(["3", "2"]);
  });

  it("gives an epic with no listed sub-issues nothing to open", () => {
    expect(drawn([issue(1, { subs: [2] })])).toEqual(["1"]);
  });

  it("still lists issues linked in a circle, and what hangs below them", () => {
    expect(drawn([issue(4, { parent: 4, subs: [4] }), issue(3, { parent: 1 }), issue(2, { parent: 1, subs: [1] }), issue(1, { parent: 2, subs: [2, 3] })])).toEqual(["4", "2", "1v", ".3"]);
  });

  describe("with a label", () => {
    const issues = [
      issue(6, { labels: ["ui"] }),
      issue(5),
      issue(4, { parent: 1, labels: ["bug"] }),
      issue(3, { parent: 2, labels: ["ui"] }),
      issue(2, { parent: 1, subs: [3] }),
      issue(1, { subs: [2, 4], labels: ["epic"] }),
    ];

    it("keeps an epic for the sub-issues that carry it, and only those", () => {
      expect(drawn(issues, "ui")).toEqual(["6", "1v", ".2v", "..3"]);
      expect(drawn(issues, "bug")).toEqual(["1v", ".4"]);
    });

    it("keeps all sub-issues of an epic that carries it", () => {
      expect(drawn(issues, "epic")).toEqual(["1v", ".2v", "..3", ".4"]);
      expect(drawn(issues, "epic", [1])).toEqual(["1>"]);
    });

    it("opens a closed epic for a match inside it", () => {
      expect(drawn(issues, "ui", [1, 2])).toEqual(["6", "1v", ".2v", "..3"]);
      expect(backlogRows(issues, "ui", new Set([1]))[1]!.toggle).toEqual({ open: true, forced: true });
    });

    it("keeps all sub-issues, open, when the epic and one of them carry it", () => {
      const both = [issue(3, { parent: 1 }), issue(2, { parent: 1, labels: ["ui"] }), issue(1, { subs: [2, 3], labels: ["ui"] })];
      expect(drawn(both, "ui", [1])).toEqual(["1v", ".2", ".3"]);
    });

    it("lists nothing when no issue carries it", () => {
      expect(drawn(issues, "docs")).toEqual([]);
    });
  });
});
