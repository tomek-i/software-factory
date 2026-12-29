import type { Issue, Project, Store } from "../store/store.js";
import type { GithubPort, LinkedIssue } from "./port.js";

/** An issue (or PR) another issue needs first, and what said so. */
export interface IssueDependency {
  number: number;
  /** `owner/name` when it is in another repository. */
  repo?: string;
  /** GitHub's own "blocked by" link, or a `Depends on: #N` line in the issue's body. */
  source: "github" | "body";
}

/** A dependency that still holds its issue back. */
export interface Blocker extends IssueDependency {
  /** Still open, or closed without its work being done (closed as not planned or duplicate, or a PR closed unmerged). */
  state: "open" | "dropped";
}

// At the start of a line or after the "·" between the facts the issue writer puts on one line, so a
// sentence that merely mentions a dependency is none.
const DEPENDS_ON = /(?:^|·)[ \t]*(?:[-*][ \t]+)?(?:\*\*|__)?Depends on(?:\*\*|__)?:(?:\*\*|__)?[ \t]*(#\d+(?:(?:[ \t]*,[ \t]*(?:and[ \t]+)?|[ \t]+and[ \t]+|[ \t]+)#\d+)*)/gim;

/** The issue numbers on the body's `Depends on: #N, #M` lines. Examples in code and hidden comments don't count. */
export function dependsOnLines(body: string): number[] {
  const text = body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1.*$|(?![\s\S]))/gm, "")
    .replace(/`[^`\n]*`/g, "");
  const numbers = [...text.matchAll(DEPENDS_ON)].flatMap((m) => [...m[1]!.matchAll(/#(\d+)/g)].map((n) => Number(n[1])));
  return [...new Set(numbers)].filter((n) => n > 0 && n <= MAX_NUMBER);
}

// GraphQL's Int: a larger number fails the whole query.
const MAX_NUMBER = 2 ** 31 - 1;

/**
 * Everything the issue depends on, from GitHub's "blocked by" links (`links`) and its body, each
 * once: the one answer to what must come before an issue.
 */
export function issueDependencies(issue: Pick<Issue, "number" | "body">, links: Pick<LinkedIssue, "number" | "repo">[]): IssueDependency[] {
  const found: IssueDependency[] = links.map((l) => ({ number: l.number, ...(l.repo ? { repo: l.repo } : {}), source: "github" as const }));
  for (const number of dependsOnLines(issue.body)) {
    if (number !== issue.number && !found.some((d) => d.number === number && !d.repo)) found.push({ number, source: "body" });
  }
  return found;
}

/**
 * Ask GitHub what still blocks these issues, and store it on them (`Issue.blockers`). Their stored
 * bodies are used, so sync or fetch them first. A number that no longer exists blocks nothing.
 */
export function refreshBlockers(store: Store, project: Project, numbers: number[], github: Pick<GithubPort, "blockedBy" | "completion">): void {
  const issues = numbers.flatMap((n) => store.getIssue(project.id, n) ?? []);
  if (issues.length === 0) return;
  const links = github.blockedBy(issues.map((i) => i.number));
  const wanted = issues.map((issue) => ({ issue, links: links.get(issue.number) ?? [], needs: issueDependencies(issue, links.get(issue.number) ?? []) }));
  const named = [...new Set(wanted.flatMap((w) => w.needs.filter((d) => d.source === "body").map((d) => d.number)))];
  const states = named.length ? github.completion(named) : new Map<number, LinkedIssue["state"]>();
  store.transaction(() => {
    for (const { issue, links: own, needs } of wanted) {
      const blockers = needs.flatMap((d): Blocker[] => {
        const state = d.source === "body" ? states.get(d.number) : own.find((l) => l.number === d.number && l.repo === d.repo)?.state;
        return state === "open" || state === "dropped" ? [{ ...d, state }] : [];
      });
      store.setBlockers(project.id, issue.number, blockers);
    }
  });
}

const nameOf = (b: Blocker) => `${b.repo ?? ""}#${b.number}`;

/** What a held issue waits on, for people: "waiting on #246"; undefined when nothing blocks it. */
export function blockersText(blockers: Blocker[]): string | undefined {
  const names = (state: Blocker["state"]) => blockers.filter((b) => b.state === state).map(nameOf);
  const [open, dropped] = [names("open"), names("dropped")];
  if (!open.length && !dropped.length) return undefined;
  return [
    open.length ? `waiting on ${open.join(", ")}` : "",
    dropped.length ? `${open.length ? "" : "waiting: "}${dropped.join(", ")} ${dropped.length > 1 ? "were" : "was"} closed without being done` : "",
  ]
    .filter(Boolean)
    .join("; ");
}
