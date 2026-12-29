import { describe, expect, it } from "vitest";
import type { Issue } from "../store/store.js";
import { byStartOrder, labelPriority, parsePriority, priorityOf } from "./priority.js";

describe("priority", () => {
  it("reads the labels it knows, and nothing else", () => {
    expect(["p0", "P3", "priority:urgent", "priority: High", "priority:medium", "priority:low"].map(parsePriority)).toEqual([0, 3, 0, 1, 2, 3]);
    expect(["p4", "p", "high", "priority", "p1-later", "constructor", "priority:constructor"].map(parsePriority)).toEqual(Array(7).fill(undefined));
  });

  it("takes the most urgent label, and a priority set by hand over any", () => {
    expect(labelPriority(["bug", "p2", "priority:high"])).toBe(1);
    expect(labelPriority(["bug"])).toBeUndefined();
    expect(priorityOf({ priority: 3, labels: ["p0"] })).toBe(3);
    expect(priorityOf({ priority: 0, labels: [] })).toBe(0);
    expect(priorityOf({ priority: null, labels: ["p0"] })).toBe(0);
  });

  it("starts by priority, any before none, then by when it was queued", () => {
    const issue = (number: number, queue_seq: number, priority: Issue["priority"], queued_at = "2026-01-01T00:00:00Z") => ({ number, queue_seq, priority, queued_at, labels: [] as string[] }) as Issue;
    const issues = [issue(1, 1, null), issue(2, 2, null), issue(3, 3, 3), issue(4, 4, 0), issue(5, 9, 3, "2025-12-31T00:00:00Z")];
    expect(issues.sort(byStartOrder).map((i) => i.number)).toEqual([4, 5, 3, 1, 2]);
  });
});
