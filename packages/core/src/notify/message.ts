import type { FactoryConfig } from "@factory/shared";
import { quietMentions } from "../pipeline/shared.js";
import { runCost } from "../service/runs.js";
import { parkingEvent, waitingOn } from "../service/waiting.js";
import type { Project, Run, Store } from "../store/store.js";
import { redactPaths } from "../util/redact.js";
import type { Notification, NotifyEvent } from "./notify.js";

const REASON_MAX = 300;

/** The message about a run that just stopped for a person, failed or merged. */
export function runNotification(store: Store, project: Project, config: FactoryConfig, run: Run, event: Exclude<NotifyEvent, "paused">, reason: string): Notification {
  const issue = run.issue_number !== null ? store.getIssue(project.id, run.issue_number) : undefined;
  const ref = run.issue_number !== null ? `#${run.issue_number}` : `run ${run.id.slice(0, 8)}`;
  const heading = { waiting: "waits for you", failed: "failed", merged: "merged" }[event];
  const lines = [issue ? `#${issue.number} ${issue.title}` : run.title];
  if (event === "waiting") lines.push(...waitingLines(store, project, run, reason));
  else if (event === "failed") lines.push(short(reason));
  else if (run.pr_number !== null) lines.push(`PR #${run.pr_number}`);
  lines.push(`Cost so far: $${runCost(store, run.id).toFixed(2)}`);
  const link = config.notify.base_url ? `${withoutTrailingSlashes(config.notify.base_url)}/runs/${encodeURIComponent(project.id)}/${encodeURIComponent(run.id)}` : undefined;
  return publishable({ event, title: `${project.name} ${ref} ${heading}`, body: lines.join("\n"), ...(link ? { link } : {}) }, [project.repo_path, run.worktree_path]);
}

/** The message when runs stop for the subscription's usage limit. */
export function pausedNotification(project: Project, resetsAt?: string): Notification {
  return {
    event: "paused",
    title: `${project.name}: usage limit reached`,
    body: resetsAt ? `Runs wait until ${resetsAt}, then carry on.` : "Runs wait until the limit resets, then carry on.",
  };
}

/** What `factory notify test` sends. */
export function sampleNotification(project: Project, config: FactoryConfig): Notification {
  return {
    event: "waiting",
    title: `${project.name}: test message from the factory`,
    body: "Notifications work. Messages like this one come when a run waits for you or fails.",
    ...(config.notify.base_url ? { link: config.notify.base_url } : {}),
  };
}

function waitingLines(store: Store, project: Project, run: Run, reason: string): string[] {
  const waiting = waitingOn(store, project, run);
  const why = short(reason || (parkingEvent(store.listEvents(run.id))?.reason ?? ""));
  const lines = [run.waiting_gate ? `At the ${run.waiting_gate} gate: ${why}` : why];
  if (waiting.capReached && !reason.includes(waiting.capReached)) lines.push(`Loop cap: ${waiting.capReached}`);
  if (waiting.failure?.items.length) {
    const names = waiting.failure.items.map((i) => i.name);
    lines.push(`${FAILURES[waiting.failure.kind]}: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`);
  }
  return lines.filter(Boolean);
}

const FAILURES = { checks: "Failed checks", quality_gate: "Failed in the quality gate", findings: "Confirmed findings", feedback: "Open feedback" } as const;

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

function short(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 1)}…` : line;
}

/** Messages leave the machine: no local paths, and no @mentions that would notify someone. */
function publishable(n: Notification, roots: (string | null)[]): Notification {
  const clean = (text: string) => quietMentions(redactPaths(text, { roots: roots.filter((r): r is string => !!r) }));
  return { ...n, title: clean(n.title), body: clean(n.body) };
}
