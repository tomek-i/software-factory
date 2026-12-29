import { LABEL_COLOR } from "@factory/shared";
import type { IssueInput, Project, Store } from "../store/store.js";
import { runCommand, type CommandRunner } from "../util/exec.js";

const FIELDS = "number,title,body,state,author,labels,url,updatedAt";

interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
  author: { login: string } | null;
  labels: { name: string; color: string }[];
  url: string;
  updatedAt: string;
}

export class GithubError extends Error {}

function toInput(issue: GhIssue): IssueInput {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state.toLowerCase() === "open" ? "open" : "closed",
    // Deleted accounts come back as null.
    author: issue.author?.login ?? "ghost",
    labels: issue.labels.map((l) => l.name),
    // Colors end up in a page's style, so only plain hex gets through; the label itself always stays.
    label_colors: Object.fromEntries(issue.labels.filter((l) => LABEL_COLOR.test(l.color)).map((l) => [l.name, l.color])),
    url: issue.url,
    gh_updated_at: issue.updatedAt,
  };
}

function gh<T>(args: string[], cwd: string, run: CommandRunner): T {
  const command = `gh ${args.slice(0, 2).join(" ")}`;
  const result = run("gh", args, { cwd });
  if (result.code !== 0) throw new GithubError(`${command} failed: ${result.stderr || "unknown error"}`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new GithubError(`${command} returned unexpected output: ${result.stdout.slice(0, 200) || "(empty)"}`);
  }
}

function requireRepo(project: Project): string {
  if (!project.github_repo) throw new GithubError(`project ${project.name} has no GitHub repository`);
  return project.github_repo;
}

export interface SyncResult {
  open: number;
  closed: number;
}

/**
 * Mirror the repository's open issues into the local store. Issues that are no longer
 * open on GitHub are marked closed and removed from the queue. Labels are shown
 * and order the queue (scheduler/priority.ts); they never queue anything.
 */
export function syncIssues(store: Store, project: Project, run: CommandRunner = runCommand, limit = 500): SyncResult {
  const repo = requireRepo(project);
  const syncStartedAt = new Date().toISOString();
  const issues = gh<GhIssue[]>(
    ["issue", "list", "-R", repo, "--state", "open", "--limit", String(limit), "--json", FIELDS],
    project.repo_path,
    run,
  );
  if (issues.length >= limit) {
    // A truncated list would wrongly close every issue past the limit.
    throw new GithubError(`more than ${limit} open issues; raise the sync limit`);
  }
  const numbers = issues.map((i) => i.number);
  const login = store.pendingFactoryClaims(project.id, numbers).length > 0 ? factoryLogin(project, run) : undefined;
  return store.transaction(() => {
    for (const issue of issues) store.upsertIssue(project.id, toInput(issue));
    if (login !== undefined) store.settleFactoryClaims(project.id, numbers, login);
    const closed = store.closeIssuesExcept(
      project.id,
      issues.map((i) => i.number),
      syncStartedAt,
    );
    return { open: issues.length, closed };
  });
}

/** Fetch a single issue (open or closed) and store it, e.g. when queueing an issue that was never synced. */
export function fetchIssue(store: Store, project: Project, number: number, run: CommandRunner = runCommand): void {
  const repo = requireRepo(project);
  const issue = gh<GhIssue>(["issue", "view", String(number), "-R", repo, "--json", FIELDS], project.repo_path, run);
  // `gh issue view` happily returns pull requests too; a PR description is not an issue to build from.
  if (/\/pull\/\d+/.test(issue.url)) throw new GithubError(`#${number} is a pull request, not an issue`);
  // A transferred issue can resolve to a different number; don't silently store the wrong one.
  if (issue.number !== number) throw new GithubError(`#${number} resolved to #${issue.number}`);
  const login = store.pendingFactoryClaims(project.id, [number]).length > 0 ? factoryLogin(project, run) : undefined;
  store.upsertIssue(project.id, toInput(issue));
  if (login !== undefined) store.settleFactoryClaims(project.id, [number], login);
}

/**
 * The gh login the factory opens issues as. Asked only to settle a factory claim from `factory
 * import`: GitHub, not the file, says who opened an issue.
 */
function factoryLogin(project: Project, run: CommandRunner): string {
  const user = gh<{ login?: unknown }>(["api", "user"], project.repo_path, run);
  if (typeof user.login !== "string" || user.login === "") throw new GithubError("gh api user returned no login");
  return user.login;
}
