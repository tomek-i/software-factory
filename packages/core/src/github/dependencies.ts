import type { Issue, Project, Store } from "../store/store.js";
import type { GithubPort, LinkedIssue, Readable } from "./port.js";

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
// sentence that merely mentions a dependency is none. It has to name an issue first; then every number
// up to the end of the line (or the next "·") counts: one too many holds an issue, one too few starts it early.
const DEPENDS_ON = /(?:^|·)[ \t]*(?:[-*>][ \t]+)?[*_]{0,2}Depends on[*_]{0,2}:[*_]{0,2}[ \t]*((?:[\w.-]{1,100}\/[\w.-]{1,100})?#\d[^·\r\n]*)/gim;
// Not the "#5" of "acme/api#5": another repository's issue counts only as a GitHub link.
const NUMBER = /(?<![\w./-])#(\d+)/g;

/** The issue numbers on the body's `Depends on: #N, #M` lines. Examples in code and hidden comments don't count. */
export function dependsOnLines(body: string): number[] {
  const text = body
    // Code before comments: a "<!--" quoted in code opens none. A line such as ```code``` is no fence.
    .replace(/^[ \t]*(```|~~~)[^`\n]*$[\s\S]*?(?:^[ \t]*\1.*$|(?![\s\S]))/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const numbers = [...text.matchAll(DEPENDS_ON)].flatMap((m) => [...m[1]!.matchAll(NUMBER)].map((n) => Number(n[1])));
  return [...new Set(numbers)].filter((n) => n > 0 && n <= MAX_NUMBER);
}

// GraphQL's Int: a larger number fails the whole query.
const MAX_NUMBER = 2 ** 31 - 1;

/** The most issues one body may name: anyone who can edit it could otherwise have thousands read at every sync. */
export const MAX_DEPENDS_ON = 50;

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
 * Returns the issues it could not tell for, with why; what was stored on those stays.
 */
export function refreshBlockers(store: Store, project: Project, numbers: number[], github: Pick<GithubPort, "blockedBy" | "completion">): Map<number, string> {
  const failed = new Map<number, string>();
  const issues = numbers.flatMap((n) => store.getIssue(project.id, n) ?? []);
  if (issues.length === 0) return failed;
  const links = github.blockedBy(issues.map((i) => i.number));
  const wanted = issues.flatMap((issue) => {
    const own = links.get(issue.number) ?? [];
    if (own === "unreadable") failed.set(issue.number, "GitHub doesn't show everything it is blocked by");
    else if (dependsOnLines(issue.body).length > MAX_DEPENDS_ON) failed.set(issue.number, `it names more than ${MAX_DEPENDS_ON} issues it depends on`);
    else return [{ issue, links: own, needs: issueDependencies(issue, own) }];
    return [];
  });
  const named = [...new Set(wanted.flatMap((w) => w.needs.filter((d) => d.source === "body").map((d) => d.number)))];
  const states = named.length ? github.completion(named) : new Map<number, Readable<LinkedIssue["state"]>>();
  store.transaction(() => {
    for (const { issue, links: own, needs } of wanted) {
      const stateOf = (d: IssueDependency) => (d.source === "body" ? states.get(d.number) : own.find((l) => l.number === d.number && l.repo === d.repo)?.state);
      const unreadable = needs.find((d) => stateOf(d) === "unreadable");
      if (unreadable) {
        failed.set(issue.number, `GitHub doesn't show #${unreadable.number}`);
        continue;
      }
      const blockers = needs.flatMap((d): Blocker[] => {
        const state = stateOf(d);
        return state === "open" || state === "dropped" ? [{ ...d, state }] : [];
      });
      store.setBlockers(project.id, issue.number, blockers);
    }
  });
  return failed;
}

/**
 * The stored blockers that still hold an issue. One closed here since GitHub was last asked counts as
 * gone: the scheduler asks again before it starts the issue.
 */
export function openBlockers(store: Store, projectId: string, issue: Pick<Issue, "blockers">): Blocker[] {
  return issue.blockers.filter((b) => b.state === "dropped" || b.repo !== undefined || store.getIssue(projectId, b.number)?.state !== "closed");
}

const nameOf = (b: Blocker) => `${b.repo ?? ""}#${b.number}`;
const NAMES_SHOWN = 5;
const listOf = (names: string[]) => (names.length > NAMES_SHOWN ? `${names.slice(0, NAMES_SHOWN).join(", ")} and ${names.length - NAMES_SHOWN} more` : names.join(", "));

/** What a held issue waits on, for people: "waiting on #246"; undefined when nothing blocks it. */
export function blockersText(blockers: Blocker[]): string | undefined {
  const names = (state: Blocker["state"]) => blockers.filter((b) => b.state === state).map(nameOf);
  const [open, dropped] = [names("open"), names("dropped")];
  if (!open.length && !dropped.length) return undefined;
  return [
    open.length ? `waiting on ${listOf(open)}` : "",
    dropped.length ? `${open.length ? "" : "waiting: "}${listOf(dropped)} ${dropped.length > 1 ? "were" : "was"} closed without being done` : "",
  ]
    .filter(Boolean)
    .join("; ");
}
