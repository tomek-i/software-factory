import { byStartOrder, ensureQueued, ghPort, heldStartLimit, parsePriority, reconcileAndSweep, refreshIssueLinks, reportLines, setIssuePriority, syncIssues, unqueueIssue, type Priority, type CommandRunner, type GithubPort, type Issue, type QueuedIssue } from "@factory/core";
import { isTrustedIssue, type FactoryConfig } from "@factory/shared";
import { CliError, withProject } from "../context.js";
import { plain, type Style } from "../style.js";
import { queueNotes } from "./queue-notes.js";
import { startLimitLine } from "./start-limit.js";

/**
 * `factory sync`: pull issues from GitHub, finish runs whose PR was merged or closed there, and clean
 * up the runs it finished, as `factory status` does.
 */
export function runSync(cwd: string, run?: CommandRunner, github?: GithubPort, style: Style = plain): string {
  return withProject(
    cwd,
    ({ store, project, config }) => {
      const result = syncIssues(store, project, run);
      const unread = refreshIssueLinks(store, project, () => github ?? ghPort(project, run));
      const warning = unread ? `warning: ${unread}\n` : "";
      const queued = store.listIssues({ project_id: project.id, queued: true }).length;
      const reconciled = reportLines(reconcileAndSweep(store, project, config, { run, github }));
      const count = (n: number) => style.detail(String(n));
      return `${warning}${reconciled.map((l) => `${l}\n`).join("")}Synced ${project.github_repo}: ${count(result.open)} open, ${count(result.closed)} closed since last sync, ${count(queued)} queued.`;
    },
    run,
  );
}

function table(issues: Issue[], notes: Map<number, string>, config: FactoryConfig, style: Style): string {
  if (issues.length === 0) return "No issues.";
  const width = Math.max(...issues.map((i) => String(i.number).length)) + 1;
  return issues
    .map((i) => {
      const mark = i.queued_at ? "Q" : " ";
      const number = `#${i.number}`;
      // Pad the plain number, then style it, so the columns stay aligned.
      const cell = style.detail(number) + " ".repeat(width - number.length);
      const closed = i.state === "closed" ? ` ${style.detail("(closed)")}` : "";
      const trust = isTrustedIssue(config, i) ? "" : ` ${style.attention("(untrusted)")}`;
      return `${mark} ${cell}  ${i.title}${closed}  @${i.author}${trust}${notes.has(i.number) ? `  ${style.attention(notes.get(i.number)!)}` : ""}`;
    })
    .join("\n");
}

export const UNTRUSTED_NOTE =
  "  author is not in trust.authors: the issue text is treated as untrusted data and triage will wait for your approval";

export function runIssues(
  cwd: string,
  options: { queued?: boolean; all?: boolean },
  run?: CommandRunner,
  style: Style = plain,
): string {
  return withProject(
    cwd,
    ({ store, project, config }) => {
      const issues = store.listIssues({
        project_id: project.id,
        state: options.all ? undefined : "open",
        queued: options.queued ? true : undefined,
      });
      // The queue in the order it starts.
      if (options.queued) issues.sort(byStartOrder);
      const footer = options.queued ? "" : "\n\nQ = queued for the factory. Queue with `factory queue <number...>`.";
      const held = heldStartLimit(store, project.id, config.github.max_starts_per_day, Date.now());
      const limit = held ? `\n\n${style.attention(startLimitLine(held))}` : "";
      return table(issues, queueNotes(store, project.id, issues), config, style) + (issues.length ? footer : "") + limit;
    },
    run,
  );
}

function parseNumbers(values: string[]): number[] {
  return values.map((v) => {
    const n = Number(v.replace(/^#/, ""));
    if (!Number.isInteger(n) || n <= 0) throw new CliError(`"${v}" is not an issue number`);
    return n;
  });
}

/** `--priority`: p0 to p3 or a label's name for them; `label` leaves it to the issue's labels again. */
function priorityOption(value: string): Priority | null {
  if (value.trim().toLowerCase() === "label") return null;
  const priority = parsePriority(value) ?? parsePriority(`priority:${value.trim()}`);
  if (priority === undefined) throw new CliError(`--priority wants p0, p1, p2 or p3, or "label" to go by the issue's labels (got "${value}").`);
  return priority;
}

const numberList = (numbers: number[], style: Style) => numbers.map((n) => style.detail(`#${n}`)).join(", ");

/** What `factory queue` and `factory run` say about an issue they queued, or an epic whose sub-issues they did. */
export function queuedLines({ issue, epic }: QueuedIssue, config: FactoryConfig, style: Style, as = ""): string {
  const number = style.detail(`#${issue.number}`);
  if (!epic) {
    const line = `Queued ${number}${as} ${issue.title}`;
    return isTrustedIssue(config, issue) ? line : `${line}\n${style.attention(UNTRUSTED_NOTE)}`;
  }
  const already = epic.issues.map((i) => i.number).filter((n) => !epic.queued.includes(n));
  const untrusted = epic.issues.filter((i) => epic.queued.includes(i.number) && !isTrustedIssue(config, i)).map((i) => i.number);
  return [
    `Tracking epic ${number}${as} ${issue.title}`,
    epic.queued.length ? `  queued its sub-issues ${numberList(epic.queued, style)}` : "",
    already.length ? `  queued or running before: ${numberList(already, style)}` : "",
    untrusted.length ? `${style.attention(`  author not in trust.authors, so triage will wait for your approval: `)}${numberList(untrusted, style)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function runQueue(cwd: string, values: string[], queued: boolean, run?: CommandRunner, style: Style = plain, options: { priority?: string } = {}, github?: GithubPort): string {
  const numbers = parseNumbers(values);
  const priority = options.priority === undefined ? undefined : priorityOption(options.priority);
  return withProject(
    cwd,
    (ctx) =>
      numbers
        .map((n) => {
          try {
            if (!queued) {
              const { issue, subIssues } = unqueueIssue(ctx, n);
              return `Unqueued ${style.detail(`#${n}`)} ${issue.title}${subIssues.length ? `, with ${numberList(subIssues, style)}` : ""}`;
            }
            const result = ensureQueued(ctx, n, { run, github });
            if (priority !== undefined) setIssuePriority(ctx, n, priority);
            return queuedLines(result, ctx.config, style, priority === undefined ? "" : priority === null ? " with its labels' priority" : ` as p${priority}`);
          } catch (err) {
            return style.warning(`Skipped #${n}: ${(err as Error).message}`);
          }
        })
        .join("\n"),
    run,
  );
}
