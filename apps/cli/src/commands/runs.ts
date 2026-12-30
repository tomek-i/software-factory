import { existsSync, readFileSync } from "node:fs";
import {
  applyStreamLine,
  approveRun,
  cancelRun,
  continuation,
  driveIssue,
  emptySummary,
  ensureQueued,
  epicStart,
  FactoryEvents,
  findRun,
  heldStartLimit,
  isPaused,
  mergeSlotText,
  pauseRun,
  raisedText,
  reconcileAndSweep,
  rejectRun,
  reportLines,
  resumeRun,
  runCost,
  trustedConfig,
  unpauseRun,
  waitingOn,
  type CommandRunner,
  type DriveOutcome,
  type DroppedMedia,
  type FactoryEvent,
  type GithubPort,
  type QueuedIssue,
  type Run,
  type ServiceContext,
  type Store,
  type Waiting,
} from "@factory/core";
import { isTerminal, type Gate, type RunState } from "@factory/shared";
import { CliError, withProject, withProjectAsync } from "../context.js";
import { plain, type Style } from "../style.js";
import { queuedLines } from "./issues.js";
import { lessonsNote } from "./lessons.js";
import { epicLine, queueLine } from "./queue-notes.js";
import { startLimitLine } from "./start-limit.js";

export interface RunDeps {
  run?: CommandRunner;
  /** Environment for agents (tests point FACTORY_CLAUDE_BIN at the fake). */
  env?: NodeJS.ProcessEnv;
  github?: GithubPort;
  print?: (line: string) => void;
  /** How to style output; plain unless the caller decided colour is on. */
  style?: Style;
}

function parseIssueNumber(value: string): number {
  const n = Number(value.replace(/^#/, ""));
  if (!Number.isInteger(n) || n <= 0) throw new CliError(`"${value}" is not an issue number`);
  return n;
}

export function formatEvent(event: FactoryEvent, style: Style): string | undefined {
  switch (event.type) {
    case "run:state":
      return style.transition(`-> ${style.state(event.to)}: ${event.reason}`);
    case "agent:start":
      return `[${event.role}] ${event.resumed ? "resuming" : "starting"} agent ${style.detail(event.agentRunId)}`;
    case "agent:activity":
      return `    ${event.summary}`;
    case "agent:end": {
      const cost = event.costUsd != null ? ` ${style.detail(`($${event.costUsd.toFixed(2)})`)}` : "";
      return `[${event.role}] ${style.agent(event.status)}${cost}`;
    }
    case "gate:check": {
      const result = style.check(event.passed, event.passed ? "passed" : "FAILED");
      return `[gate] ${event.name}: ${result} ${style.detail(`(${(event.durationMs / 1000).toFixed(1)}s)`)}`;
    }
    case "gate:wait":
      return `[gate] ${style.attention("waiting for a check slot")}: another run on this machine is running its checks`;
    case "gate:slot":
      return "[gate] got a check slot";
    case "merge:wait":
      return `[merge] ${style.attention(`waiting to merge${event.after === undefined ? "" : ` after #${event.after}`}`)}`;
    case "merge:slot":
      return "[merge] its turn to merge";
    case "info":
      return `    ${event.message}`;
  }
}

/** The verdict file a gate is about, as a `factory show` short name. */
const GATE_FILE: Partial<Record<Gate, string>> = { triage: "triage", critic: "critic" };

/** "See it with: `factory show ...`" for a run waiting at a gate, naming the file the gate is about. */
export function showHint(run: Pick<Run, "id" | "waiting_gate">): string {
  const file = run.waiting_gate ? GATE_FILE[run.waiting_gate] : undefined;
  return `See it with: \`factory show ${run.id}${file ? ` ${file}` : ""}\`.`;
}

export function describeOutcome(outcome: DriveOutcome, run: Run, issue: number, style: Style): string {
  const id = style.detail(run.id);
  switch (outcome.kind) {
    case "parked":
      if (outcome.state === "needs_info") return `Run ${id} is ${style.state("needs_info", "waiting for answers")} on issue #${issue}.`;
      return run.waiting_gate
        ? [
            `Run ${id} is ${style.state("needs_human", `waiting at the ${run.waiting_gate} gate`)}: ${outcome.reason}`,
            showHint(run),
            style.hint(`Approve with \`factory approve ${run.id}\`, or reject with \`factory reject ${run.id} -m "<why>"\`.`),
          ].join("\n")
        : [
            `Run ${id} ${style.state("needs_human", "needs you")}: ${outcome.reason}`,
            `See \`factory logs ${run.id}\`. Send it on with \`factory resume ${run.id} --to <stage> -m "<why>"\`, or stop it with \`factory cancel ${run.id}\`.`,
          ].join("\n");
    case "finished":
      return `Run ${id} finished: ${style.state(outcome.state)}.`;
    case "rate_limited":
      return `${style.agent("rate_limited", "Usage limit reached")}${outcome.resetsAt ? ` ${style.detail(`(resets ${outcome.resetsAt})`)}` : ""}. Run \`factory run ${issue}\` again after that; the run continues where it stopped.`;
    case "stopped":
      if (outcome.paused) {
        return `Run ${id} is ${style.attention("paused")} in ${style.state(outcome.state)}. Continue it with \`factory unpause ${run.id}\`, or here with \`factory run ${issue}\`.`;
      }
      return `Run ${id} stopped in ${style.state(outcome.state)}: ${outcome.reason}`;
  }
}

/**
 * Make sure the issue is synced and queued (see ensureQueued in core): typing `factory run <n>` is
 * itself the local decision to work on it. Says so when it queued something just now.
 */
function queueForRun(ctx: ServiceContext, number: number, deps: RunDeps): QueuedIssue {
  const result = ensureQueued(ctx, number, deps, { toRun: true });
  if (result.queued || result.epic?.queued.length) for (const line of queuedLines(result, ctx.config, plain).split("\n")) (deps.print ?? console.log)(line);
  return result;
}

/**
 * `factory run <issue...>`: sync and queue each issue if needed, then start (or continue) its run
 * and drive it until it needs someone. Several issues run at once, up to `concurrency.max_runs`; an
 * epic stands for its sub-issues that nothing holds back, unless it has a run from before it was one.
 */
export async function runRun(cwd: string, values: string[], options: { unsafe?: boolean }, deps: RunDeps = {}): Promise<string> {
  // Validate every argument before anything is queued or started.
  const numbers = [...new Set(values.map(parseIssueNumber))];
  return withProjectAsync(
    cwd,
    async (ctx) => {
      for (const line of reportLines(reconcileAndSweep(ctx.store, ctx.project, ctx.config, deps))) (deps.print ?? console.log)(line);
      if (numbers.length === 1) {
        const queued = queueForRun(ctx, numbers[0]!, deps);
        if (queued.epic) return runMany(ctx, numbers, options, deps, queued);
        // Typing `factory run` is the word to continue a paused run.
        return (await driveAndReport(ctx, numbers[0]!, { ...options, unpause: true }, deps)).message;
      }
      return runMany(ctx, numbers, options, deps);
    },
    deps.run,
  );
}

/**
 * Drive several issues concurrently; every line, live or final, is prefixed with its issue. `queued`
 * is what queueing the only number did, when that was done already.
 */
async function runMany(ctx: ServiceContext, numbers: number[], options: { unsafe?: boolean }, deps: RunDeps, queued?: QueuedIssue): Promise<string> {
  const print = deps.print ?? console.log;
  const style = deps.style ?? plain;
  const prefix = (n: number) => (text: string) =>
    text
      .split("\n")
      .map((line) => `${style.detail(`[#${n}]`)} ${line}`)
      .join("\n");
  const depsFor = (n: number): RunDeps => ({ ...deps, print: (line) => print(prefix(n)(line)) });

  const ready = new Set<number>();
  const results = new Map<number, string>();
  let failed = false;
  for (const n of numbers) {
    try {
      const { epic } = queued ?? queueForRun(ctx, n, depsFor(n));
      if (!epic) {
        ready.add(n);
        results.delete(n);
        continue;
      }
      const start = epicStart(ctx, epic.issues, deps);
      for (const { number } of start.ready) ready.add(number);
      for (const { issue, reason } of start.waiting) {
        // One asked for by its own number runs whatever it waits on, as `factory run` always does.
        if (!ready.has(issue.number)) results.set(issue.number, prefix(issue.number)(`Not started: ${reason}`));
      }
      if (start.ready.length === 0) results.set(n, prefix(n)("None of its sub-issues can start now."));
      else if (start.waiting.length) results.set(n, prefix(n)(`Run \`factory run ${n}\` again for the sub-issues that wait, or let \`factory work\` start them.`));
    } catch (err) {
      results.set(n, prefix(n)(`Skipped: ${(err as Error).message}`));
      failed = true;
    }
  }

  // The cap comes from the trusted config, like everything else that steers a run.
  const limit = trustedConfig(ctx.project, ctx.config, deps.run).concurrency.max_runs;
  const pending = [...ready];
  let limited = false;
  const worker = async () => {
    for (let n = pending.shift(); n !== undefined; n = pending.shift()) {
      try {
        const { message, outcome } = await driveAndReport(ctx, n, { ...options, unpause: true }, depsFor(n));
        if (outcome.kind === "rate_limited") limited = true;
        results.set(n, prefix(n)(message));
      } catch (err) {
        results.set(n, prefix(n)(`Failed: ${(err as Error).message}`));
        failed = true;
      }
      // Starting more runs after the usage limit would only create runs that stop straight away.
      if (limited) {
        for (const waiting of pending.splice(0)) {
          results.set(waiting, prefix(waiting)(`Not started: the usage limit was reached. Run \`factory run ${waiting}\` after it resets.`));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, ready.size) }, worker));

  // In the order asked for, then an epic's sub-issues.
  const summary = [...new Set([...numbers, ...results.keys()])].flatMap((n) => results.get(n) ?? []).join("\n");
  // A non-zero exit when an issue could not run, with every issue's outcome still reported.
  if (failed) throw new CliError(`not every issue ran:\n${summary}`);
  return summary;
}

/**
 * Ctrl+C cleanups for the runs this process is driving. One SIGINT handler stops all of them
 * before exiting, so a second run's lease is not left behind when several run at once.
 */
const interrupts = new Set<() => void>();

/** Stop every run this process is driving: kill its agents and give its lease back. */
export function stopActiveRuns(): number {
  const count = interrupts.size;
  for (const stop of interrupts) stop();
  return count;
}

function onSigint() {
  stopActiveRuns();
  process.exit(130);
}

/** Drive the issue's run (starting one if needed) until it needs someone, printing progress. */
async function driveAndReport(
  ctx: ServiceContext,
  number: number,
  options: { unsafe?: boolean; unpause?: boolean },
  deps: RunDeps,
): Promise<{ message: string; outcome: DriveOutcome }> {
  const print = deps.print ?? console.log;
  const style = deps.style ?? plain;
  const events = new FactoryEvents();
  events.on((e) => {
    const line = formatEvent(e, style);
    if (line) print(line);
  });

  let stop: (() => void) | undefined;
  try {
    const { outcome, run } = await driveIssue(ctx, number, options, {
      run: deps.run,
      env: deps.env,
      github: deps.github,
      owner: `cli-${process.pid}`,
      events,
      onNotice: (notice) => {
        switch (notice.type) {
          case "no_checks":
            print("Warning: no checks are configured in .factory/config.yaml on the default branch; the quality gate only scans for secrets.");
            return;
          case "unsafe_ignored":
            print(`--unsafe ignored: run ${notice.runId} already exists without it.`);
            return;
          case "unpaused":
            print(`Run ${style.detail(notice.runId)} was paused; continuing it.`);
            return;
          case "started":
            print(`Run ${style.detail(notice.run.id)} (${style.state(notice.run.state)}) for #${number} ${notice.issue.title}`);
            // Ctrl+C: stop this process's agent and give the lease back so the run can be continued right away.
            stop = notice.stop;
            if (interrupts.size === 0) process.once("SIGINT", onSigint);
            interrupts.add(stop);
        }
      },
    });
    return { message: describeOutcome(outcome, run, number, style), outcome };
  } finally {
    if (stop) {
      interrupts.delete(stop);
      if (interrupts.size === 0) process.off("SIGINT", onSigint);
    }
  }
}

/** What `factory status` says a run waits on. */
function waitingCell(run: Run, waiting: Waiting): string {
  // A closed issue outranks the gate: the work may be done elsewhere (see `factory show`).
  return [
    run.waiting_gate,
    waiting.budgetReached ? `${waiting.budgetReached.limit === "run" ? "budget" : "round budget"} reached` : undefined,
    waiting.issueClosed ? "issue closed" : undefined,
    waiting.checkSlot ? "waiting for a check slot" : undefined,
    waiting.mergeSlot ? mergeSlotText(waiting.mergeSlot) : undefined,
  ]
    .filter(Boolean)
    .join(", ");
}

/** `--budget` and `--round-budget`: a positive amount of USD, with or without the dollar sign. */
function parseBudget(flag: string, value: string): number {
  const amount = Number(value.trim().replace(/^\$/, ""));
  if (!value.trim() || !Number.isFinite(amount) || amount <= 0) throw new CliError(`${flag} wants a positive amount of USD, e.g. ${flag} 20 (got "${value}").`);
  return amount;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** `factory status`: one line per run, after finishing runs whose PR was merged or closed on GitHub. */
export function runStatus(cwd: string, options: { all?: boolean } = {}, deps: Pick<RunDeps, "run" | "style" | "github"> = {}): string {
  const style = deps.style ?? plain;
  return withProject(
    cwd,
    ({ store, project, config }) => {
      const reconciled = reportLines(reconcileAndSweep(store, project, config, deps));
      const notes = reconciled.length ? `${reconciled.join("\n")}\n\n` : "";
      const lessons = lessonsNote(store, project);
      // Said here because a queue held by the start limit otherwise looks like a factory that stopped.
      const held = heldStartLimit(store, project.id, config.github.max_starts_per_day, Date.now());
      const footer = [queueLine(store, project.id), epicLine(store, project.id), held && startLimitLine(held), lessons].filter(Boolean).map((note) => `\n\n${style.attention(note!)}`).join("");
      const runs = store.listRuns({ project_id: project.id }).filter((r) => options.all || !isTerminal(r.state));
      if (runs.length === 0) return notes + (options.all ? "No runs yet." : `No active runs. ${style.hint("`factory status --all` shows finished ones.")}`) + footer;
      const header = ["RUN", "ISSUE", "STATE", "ROUND", "COST", "WAITING"];
      const rows = runs.map((r) => [
        r.id,
        r.issue_number ? `#${r.issue_number}` : "-",
        isPaused(r) ? `${r.state} (paused)` : r.state,
        `b${r.build_iterations + 1} r${r.review_rounds + 1}${r.resync_rounds ? `, ${r.resync_rounds} re-sync${r.resync_rounds > 1 ? "s" : ""}` : ""}`,
        `$${runCost(store, r.id).toFixed(2)}`,
        waitingCell(r, waitingOn(store, project, r)),
      ]);
      const widths = header.map((_, i) => Math.max(...[header, ...rows].map((row) => row[i]!.length)));
      // Widths and padding come from the plain text; only the cell content is styled, never the padding.
      const line = (cells: string[], styled: string[]) =>
        styled.map((cell, i) => cell + " ".repeat(widths[i]! - cells[i]!.length)).join("  ").trimEnd();
      return notes + [
        line(header, header),
        ...rows.map((row, n) => {
          const [id, issue, state, round, money, waiting] = row as [string, string, string, string, string, string];
          return line(row, [style.detail(id), issue, style.state(runs[n]!.state, state), round, style.detail(money), style.attention(waiting)]);
        }),
      ].join("\n") + footer;
    },
    deps.run,
  );
}

function renderLogs(store: Store, runId: string, style: Style): string[] {
  const lines = store.listEvents(runId).map((e) => {
    const from = e.from_state ? style.state(e.from_state) : "-";
    return `${style.detail(e.created_at)}  ${from} -> ${style.state(e.to_state)}  ${e.reason}`;
  });
  for (const agent of store.listAgentRuns(runId)) {
    const cost = agent.cost_usd != null ? ` ${style.detail(`$${agent.cost_usd.toFixed(2)}`)}` : "";
    lines.push(
      "",
      `agent ${style.detail(agent.id)} ${agent.role} ${style.agent(agent.status)}${cost}  ${style.detail(`log: ${agent.log_path}`)}`,
    );
    if (agent.excerpt) lines.push(...agent.excerpt.split("\n").map((l) => `  ${l}`));
  }
  return lines;
}

/** `factory logs <run>`: events and agent excerpts; with --follow, keeps printing until the run stops moving. */
export async function runLogs(
  cwd: string,
  ref: string,
  options: { follow?: boolean; intervalMs?: number },
  deps: { run?: CommandRunner; print?: (line: string) => void; style?: Style } = {},
): Promise<string> {
  const print = deps.print ?? console.log;
  const style = deps.style ?? plain;
  return withProjectAsync(
    cwd,
    async ({ store, project }) => {
      const run = findRun(store, project, ref);
      if (!options.follow) return renderLogs(store, run.id, style).join("\n");

      let events = 0;
      const offsets = new Map<string, number>();
      for (;;) {
        // Read each time: the worktree appears only once the build starts.
        const worktree = store.getRun(run.id)?.worktree_path;
        const roots = [project.repo_path, ...(worktree ? [worktree] : [])];
        for (const e of store.listEvents(run.id).slice(events)) {
          print(style.transition(`-> ${style.state(e.to_state)}: ${e.reason}`));
          events++;
        }
        const agents = store.listAgentRuns(run.id);
        for (const agent of agents) {
          if (!agent.log_path || !existsSync(agent.log_path)) continue;
          const text = readFileSync(agent.log_path, "utf8");
          const from = offsets.get(agent.id) ?? 0;
          // Only complete lines; a partially written line is picked up next time.
          const end = text.lastIndexOf("\n") + 1;
          if (end <= from) continue;
          for (const line of text.slice(from, end).split("\n")) {
            for (const activity of applyStreamLine(emptySummary(), line, roots)) print(`[${agent.role}] ${activity}`);
          }
          offsets.set(agent.id, end);
        }
        const current = store.getRun(run.id)!;
        // A live lease means a worker is on it; a stale agent row from a crashed worker does not.
        const busy = current.lease_expires_at !== null && current.lease_expires_at > new Date().toISOString();
        if (!busy && (isTerminal(current.state) || current.state === "needs_human" || current.state === "needs_info")) {
          return `Run ${style.detail(run.id)} is ${style.state(current.state)}.`;
        }
        // Nothing moves it until someone unpauses it.
        if (!busy && isPaused(current)) return `Run ${style.detail(run.id)} is ${style.attention("paused")} in ${style.state(current.state)}.`;
        await new Promise((r) => setTimeout(r, options.intervalMs ?? 1000));
      }
    },
    deps.run,
  );
}

/**
 * After approve or resume, carry on driving the run in this terminal, like `factory run`, unless
 * the caller said --no-run or the run went somewhere the driver cannot take further.
 */
async function continueRun(ctx: ServiceContext, run: Run, to: RunState, done: string, options: { run?: boolean }, deps: RunDeps): Promise<string> {
  const next = continuation(ctx.store, ctx.project, run, to);
  if (next === "ended") return done;
  // Set: continuation says "ended" for a run without an issue.
  const issue = run.issue_number!;
  // Driving it here would unpause it: that is for the person to say.
  if (next === "paused") return `${done}\nThe run is paused, so it was not continued. Continue it with \`factory unpause ${run.id}\`, or here with \`factory run ${issue}\`.`;
  if (options.run === false) return `${done}\nContinue with \`factory run ${issue}\`.`;
  if (next === "not_queued") {
    return `${done}\nIssue #${issue} is no longer queued, so the run was not continued. \`factory run ${issue}\` queues it again and continues.`;
  }
  (deps.print ?? console.log)(done);
  return (await driveAndReport(ctx, issue, {}, deps)).message;
}

/**
 * `factory approve <run>`: let a run waiting at a gate continue, or with --budget one that stopped at
 * its budget, and keep driving it unless --no-run.
 */
export async function runApprove(
  cwd: string,
  ref: string,
  options: { message?: string; budget?: string; roundBudget?: string; run?: boolean },
  deps: RunDeps = {},
): Promise<string> {
  return withProjectAsync(
    cwd,
    async (ctx) => {
      const budget = options.budget === undefined ? undefined : parseBudget("--budget", options.budget);
      const roundBudget = options.roundBudget === undefined ? undefined : parseBudget("--round-budget", options.roundBudget);
      const { run, gate, to, raised, labelWarning } = approveRun(ctx, ref, { message: options.message, budget, roundBudget }, deps);
      const moved = raised ? `${capitalize(raisedText(raised))} for ${run.id}; it moves to ${to}.` : `Approved the ${gate} gate of ${run.id}; it moves to ${to}.`;
      const done = `${moved}${describeLabelWarning(labelWarning)}`;
      return continueRun(ctx, run, to, done, options, deps);
    },
    deps.run,
  );
}

/**
 * `factory resume <run> --to <stage> -m <why>`: send a run parked for a human (an escalation such
 * as a failed agent or the build cap) back to an earlier stage or one step onward, and keep
 * driving it unless --no-run.
 */
export async function runResume(
  cwd: string,
  ref: string,
  options: { to: string; message: string; resetLoops?: boolean; run?: boolean },
  deps: RunDeps = {},
): Promise<string> {
  return withProjectAsync(
    cwd,
    async (ctx) => {
      const { run, to, labelWarning } = resumeRun(ctx, ref, options, deps);
      const loops = options.resetLoops ? " with a fresh loop budget" : "";
      return continueRun(ctx, run, to, `Resumed ${run.id} to ${to}${loops}.${describeLabelWarning(labelWarning)}`, options, deps);
    },
    deps.run,
  );
}

/** A line for the command's output when the run's status labels could not be set, or "". */
function describeLabelWarning(warning: string | undefined): string {
  return warning ? `\nwarning: ${warning}` : "";
}

/**
 * `factory pause <run>`: stop driving one run and keep it. The worker driving it kills its agent or
 * checks within seconds and carries on with its other runs; no worker continues it until it is unpaused.
 */
export function runPause(cwd: string, ref: string, deps: Pick<RunDeps, "run"> = {}): string {
  return withProject(
    cwd,
    (ctx) => {
      const { run, already, driven } = pauseRun(ctx, ref);
      const unpause = `Continue it with \`factory unpause ${run.id}\`.`;
      if (already) return `Run ${run.id} is already paused. ${unpause}`;
      if (run.state === "needs_human" || run.state === "needs_info") {
        return `Paused ${run.id}; it still waits for ${run.state === "needs_info" ? "its author" : "you"}, and stays paused once you decide. ${unpause}`;
      }
      const stops = driven ? " Its worker stops its agent or checks within a few seconds." : "";
      return `Paused ${run.id} in ${run.state}.${stops} Its worktree, branch and PR are kept. ${unpause}`;
    },
    deps.run,
  );
}

/** `factory unpause <run>`: clear the pause mark, so `factory work` or `factory serve` continues the run. */
export function runUnpause(cwd: string, ref: string, deps: Pick<RunDeps, "run"> = {}): string {
  return withProject(
    cwd,
    (ctx) => {
      const { run, wasPaused, next } = unpauseRun(ctx, ref);
      if (!wasPaused) return `Run ${run.id} is not paused.`;
      const done = `Unpaused ${run.id}.`;
      if (next === "ended") return done;
      const issue = run.issue_number!;
      if (run.state === "needs_human" || run.state === "needs_info") return `${done} It still waits for ${run.state === "needs_info" ? "its author" : "you"}.`;
      if (next === "not_queued") return `${done} Issue #${issue} is no longer queued, so no worker continues it; \`factory run ${issue}\` queues it again and continues.`;
      if (next === "unsafe") return `${done} It was started with --unsafe, so only \`factory run ${issue}\` continues it.`;
      return `${done} \`factory work\` or \`factory serve\` continues it from ${run.state}, or \`factory run ${issue}\` here.`;
    },
    deps.run,
  );
}

/** A line for the command's output about the run's screenshots release, or "" when it had none. */
function describeMedia(media: DroppedMedia | undefined): string {
  if (!media) return "";
  if (media.error === undefined) return `\nDeleted its screenshots release ${media.tag}.`;
  return `\nCould not delete its screenshots release (${media.error}); delete it with \`gh release delete ${media.tag}\`.`;
}

/** `factory reject <run> -m <why>`: end a run waiting at a gate. */
export function runReject(cwd: string, ref: string, options: { message: string }, deps: Pick<RunDeps, "run" | "github"> = {}): string {
  return withProject(
    cwd,
    (ctx) => {
      const rejected = rejectRun(ctx, ref, options, deps);
      const cleaned = rejected.cleaned.map((l) => `\n${l}`).join("");
      return `Rejected ${rejected.run.id} at the ${rejected.gate} gate.${describeLabelWarning(rejected.labelWarning)}${describeMedia(rejected.media)}${cleaned}`;
    },
    deps.run,
  );
}

/**
 * `factory cancel <run>`: stop its agent (and everything the agent started) and end the run. Its
 * worktree and branch are cleaned up now when no worker drives it, or else by the worker once it stopped.
 */
export function runCancel(cwd: string, ref: string, options: { message?: string }, deps: Pick<RunDeps, "run" | "github"> = {}): string {
  return withProject(
    cwd,
    (ctx) => {
      const cancelled = cancelRun(ctx, ref, options.message?.trim() || "cancelled from the CLI", deps);
      const { stopped: count, closedPr } = cancelled;
      const stopped = count ? ` Stopped ${count} agent process${count > 1 ? "es" : ""}.` : "";
      // Its issue was closed on GitHub, so its PR went with it.
      const pr = closedPr === undefined ? "" : `\nClosed PR #${closedPr} and deleted its branch: the issue was closed on GitHub.`;
      return `Cancelled ${cancelled.run.id}.${stopped}${describeLabelWarning(cancelled.labelWarning)}${describeMedia(cancelled.media)}${pr}${cancelled.cleaned.map((l) => `\n${l}`).join("")}`;
    },
    deps.run,
  );
}
