import { describe, expect, it } from "vitest";
import { Store } from "../store/store.js";
import { blockersText, dependsOnLines, issueDependencies, refreshBlockers } from "./dependencies.js";
import type { LinkedIssue, Readable } from "./port.js";

describe("dependsOnLines", () => {
  it.each([
    ["a plain line", "Depends on: #12", [12]],
    ["several numbers", "Text.\n\nDepends on: #371, #264.\nMore", [371, 264]],
    ["and", "Depends on: #1, #2 and #3", [1, 2, 3]],
    ["the issue writer's bold line, after other facts", "**UI change:** yes · **Risk:** high · **Depends on:** #12, #15\n", [12, 15]],
    ["a list item, in any case", "- depends on: #7", [7]],
    ["Windows line endings", "Depends on: #7\r\nDepends on: #8\r\n", [7, 8]],
    ["one number twice", "Depends on: #7\nDepends on: #7", [7]],
    ["a sentence", "What this depends on: #3 was discussed. It depends on #4.", []],
    ["inline code", "Write `Depends on: #5` in the body, or (`**Depends on:** #12`).", []],
    ["a code block", "```\nDepends on: #5\n```\nDepends on: #6", [6]],
    ["a code block never closed", "```\nDepends on: #5\n", []],
    ["a hidden comment", "<!--\nDepends on: #5\n-->", []],
    ["no number", "Depends on: nothing", []],
    ["text and other separators between the numbers", "Depends on: #12 (the API), #15; #16 & #17", [12, 15, 16, 17]],
    ["only the facts before the next one", "**Depends on:** #12 · **Replaces:** #15", [12]],
    ["not another repository's number", "Depends on: acme/api#5, #6", [6]],
    ["a quoted or italic line", "> *Depends on:* #4", [4]],
    ["past a comment marker in inline code", "Uses `<!--` markers.\n\nDepends on: #5", [5]],
    ["past a comment marker in a code block", "```\n<!--\n```\nDepends on: #5", [5]],
    ["past code on one line that looks like a fence", "```npm i```\n\nDepends on: #5", [5]],
    ["a number after a word", "Depends on: nothing (#5 is separate)", []],
    ["a number GitHub can't have", "Depends on: #99999999999", []],
  ])("reads %s", (_name, body, numbers) => {
    expect(dependsOnLines(body)).toEqual(numbers);
  });

  it("stays fast on a hostile body", () => {
    const started = Date.now();
    dependsOnLines(`Depends on: ${"#1 ".repeat(50_000)}${"`".repeat(50_000)}${"<!--".repeat(20_000)}`);
    dependsOnLines(`${"```\n".repeat(30_001)}${" ".repeat(50_000)}`);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("issueDependencies", () => {
  it("says where each came from, once each, and never the issue itself", () => {
    expect(issueDependencies({ number: 5, body: "Depends on: #5, #6, #7" }, [{ number: 6 }, { number: 7, repo: "acme/api" }])).toEqual([
      { number: 6, source: "github" },
      { number: 7, repo: "acme/api", source: "github" },
      { number: 7, source: "body" },
    ]);
  });
});

function setup(body: string, links: Readable<LinkedIssue[]>, states: Record<number, Readable<LinkedIssue["state"]>>) {
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "shop", repo_path: "/shop", github_repo: "acme/shop" });
  store.upsertIssue(project.id, { number: 1, title: "t", body, state: "open", author: "alice", labels: [], label_colors: {}, url: "u", gh_updated_at: "2026-01-01T00:00:00Z" });
  const asked: number[][] = [];
  const github = {
    blockedBy: () => new Map([[1, links]]),
    completion: (numbers: number[]) => (asked.push(numbers), new Map(numbers.flatMap((n) => (states[n] ? [[n, states[n]] as const] : [])))),
  };
  store.setBlockers(project.id, 1, [{ number: 99, source: "github", state: "open" }]);
  const failed = [...refreshBlockers(store, project, [1], github)];
  return { blockers: store.getIssue(project.id, 1)!.blockers, asked, failed };
}

describe("refreshBlockers", () => {
  it("keeps what is still open or was dropped, and lets go of what is done or never existed", () => {
    const { blockers, asked } = setup(
      "Depends on: #2, #3, #4, #404",
      [
        { number: 5, state: "open" },
        { number: 6, state: "done" },
        { number: 9, repo: "acme/api", state: "open" },
      ],
      { 2: "open", 3: "done", 4: "dropped" },
    );
    expect(asked).toEqual([[2, 3, 4, 404]]);
    expect(blockers).toEqual([
      { number: 5, source: "github", state: "open" },
      { number: 9, repo: "acme/api", source: "github", state: "open" },
      { number: 2, source: "body", state: "open" },
      { number: 4, source: "body", state: "dropped" },
    ]);
    expect(blockersText(blockers)).toBe("waiting on #5, acme/api#9, #2; #4 was closed without being done");
  });

  it("asks GitHub nothing more for an issue whose body names none", () => {
    expect(setup("", [], {})).toEqual({ blockers: [], asked: [], failed: [] });
  });

  it("says which issue it can't tell for, and keeps what was stored on it", () => {
    const stored = [{ number: 99, source: "github", state: "open" }];
    expect(setup("", "unreadable", {})).toMatchObject({ blockers: stored, failed: [[1, "GitHub doesn't show everything it is blocked by"]] });
    expect(setup("Depends on: #2, #3", [], { 2: "done", 3: "unreadable" })).toMatchObject({ blockers: stored, failed: [[1, "GitHub doesn't show #3"]] });
  });

  it("asks nothing about a body naming more issues than anyone needs, and doesn't let the issue go", () => {
    const names = (n: number) => `Depends on: ${Array.from({ length: n }, (_, i) => `#${i + 2}`).join(" ")}`;
    expect(setup(names(50), [], {}).failed).toEqual([]);
    expect(setup(names(51), [], {})).toMatchObject({ asked: [], failed: [[1, "it names more than 50 issues it depends on"]] });
  });
});

describe("blockersText", () => {
  it("says a dropped blocker keeps the issue waiting", () => {
    expect(blockersText([])).toBeUndefined();
    expect(blockersText([{ number: 4, source: "github", state: "dropped" }])).toBe("waiting: #4 was closed without being done");
    const many = Array.from({ length: 8 }, (_, i) => ({ number: i + 1, source: "body" as const, state: "open" as const }));
    expect(blockersText(many)).toBe("waiting on #1, #2, #3, #4, #5 and 3 more");
  });
});
