import { byStartOrder, fetchIssue, ghPort, heldStartLimit, parsePriority, reconcileAndSweep, refreshBlockers, reportLines, syncIssues, waitingToStart, type Priority, type CommandRunner, type GithubPort, type Issue } from "@factory/core";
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
      const waiting = waitingToStart(store, project.id).map((i) => i.number);
      let warning = "";
      try {
        if (waiting.length) refreshBlockers(store, project, waiting, github ?? ghPort(project, run));
      } catch (err) {
        warning = `warning: could not read what the queued issues depend on: ${(err as Error).message.split("\n")[0]}\n`;
      }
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

export function runQueue(cwd: string, values: string[], queued: boolean, run?: CommandRunner, style: Style = plain, options: { priority?: string } = {}): string {
  const numbers = parseNumbers(values);
  const priority = options.priority === undefined ? undefined : priorityOption(options.priority);
  return withProject(
    cwd,
    ({ store, project, config }) =>
      numbers
        .map((n) => {
          try {
            // Queueing an issue that was never synced fetches just that issue.
            if (queued && !store.getIssue(project.id, n)) fetchIssue(store, project, n, run);
            const issue = store.setQueued(project.id, n, queued);
            if (priority !== undefined) store.setPriority(project.id, n, priority);
            const as = priority === undefined ? "" : priority === null ? " with its labels' priority" : ` as p${priority}`;
            const line = `${queued ? "Queued" : "Unqueued"} ${style.detail(`#${n}`)}${as} ${issue.title}`;
            return queued && !isTrustedIssue(config, issue) ? `${line}\n${style.attention(UNTRUSTED_NOTE)}` : line;
          } catch (err) {
            return style.warning(`Skipped #${n}: ${(err as Error).message}`);
          }
        })
        .join("\n"),
    run,
  );
}
