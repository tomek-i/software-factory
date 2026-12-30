import { randomBytes } from "node:crypto";
import { isTrustedAuthor, STAGES, type FactoryConfig, type RunState } from "@factory/shared";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import { blockersText, refreshBlockers } from "../github/dependencies.js";
import { refreshHierarchy } from "../github/hierarchy.js";
import { fetchIssue, syncIssues, type SyncResult } from "../github/issues.js";
import { FACTORY_MARKER_PREFIX, ghPort, type GithubPort, type IssueComment } from "../github/port.js";
import type { DriveOutcome } from "../pipeline/driver.js";
import { listRegistered, type RegistryEntry } from "../registry.js";
import { pausedNotification } from "../notify/message.js";
import { notifyAll, type NotifyDeps } from "../notify/notify.js";
import { auditDue, listAudits, type AuditRecord } from "../security/audit.js";
import { auditProject } from "../service/audit.js";
import { openRegisteredProject, type ProjectContext } from "../service/project.js";
import { reconcileAndSweep, reportLines } from "../service/reconcile.js";
import { answerRun, driveIssue, trustedConfig, type DriveDeps, type Driven, type DriveOptions } from "../service/runs.js";
import type { Issue, Project, Run } from "../store/store.js";
import type { CommandRunner } from "../util/exec.js";
import { byStartOrder } from "./priority.js";
import { atStartLimit, readyToStart, refreshQueueBlockers, startLimit, waitingToStart, type StartLimit } from "./start-limit.js";
import { readStopRequest, type StopRequest } from "./stop.js";

/**
 * Works through the queues of the projects it is given: continues runs nobody is working
 * on (a worker died, or a run was stopped), then starts queued issues, within the limits. Every run
 * is driven with `driveIssue`, exactly as `factory run` does, so trust, gates and hard rules apply
 * the same way. `factory work` runs it in the foreground; `factory serve` will run it in the server.
 */

/** Drives one issue's run until it needs someone; `driveIssue` outside tests. */
export type DriveFn = (ctx: ProjectContext, number: number, options: DriveOptions, deps: DriveDeps) => Promise<Driven>;

/** Scans a project's default branch (`auditProject` outside tests); records a failed scan rather than throwing. */
export type AuditFn = (ctx: ProjectContext, signal: AbortSignal) => Promise<AuditRecord>;

/**
 * Adds an answer to the issue and sends its run waiting in `needs_info` back to triage (`answerRun`
 * outside tests); `source` says where the answer came from.
 */
export type AnswerFn = (ctx: ProjectContext, runId: string, answer: string, source: string) => void;

/** A run sent back to triage because its issue's author (or a trusted author) answered on GitHub. */
export interface Retriaged {
  issue: number;
  runId: string;
  /** Who answered. */
  authors: string[];
}

export type SchedulerEvent =
  /** Progress of a run the scheduler drives. */
  | { type: "run"; project: string; issue: number; event: FactoryEvent }
  | { type: "started"; project: string; issue: number; run: Run; recovered: boolean }
  | { type: "finished"; project: string; issue: number; run: Run; outcome: DriveOutcome }
  | { type: "failed"; project: string; issue: number; error: string }
  /** Something the scheduler could not use: a project that doesn't open, an issue it couldn't fetch. */
  | { type: "skipped"; project: string; issue?: number; reason: string }
  | { type: "notice"; project: string; issue?: number; message: string }
  /** A queued issue is held back by what it depends on; said once, and again when that changes. */
  | { type: "waiting"; project: string; issue: number; reason: string }
  /** A tick went wrong (the project list or a database could not be read); the next one tries again. */
  | { type: "error"; message: string }
  | { type: "paused"; until: string }
  | { type: "resumed" }
  /** A project's queued issues wait for `github.max_starts_per_day`: said once, not every tick. */
  | { type: "limited"; project: string; started: number; max: number; until?: string }
  /** A project held by its start limit starts queued issues again. */
  | { type: "unlimited"; project: string }
  | { type: "stopping"; now: boolean; interrupted: number }
  /** A scheduled or requested audit of a project's default branch. */
  | { type: "audit_started"; project: string }
  | { type: "audit_finished"; project: string; status: AuditRecord["status"]; findings: number }
  /** git could not give the audit a checkout; tried again after a cooldown. */
  | { type: "audit_failed"; project: string; error: string }
  /**
   * A project's issues were synced with GitHub (every `github.poll_interval_sec`): `added` issues are
   * new in the backlog, `closed` were closed on GitHub; `reconciled` are reconcileAndSweep's lines.
   */
  | { type: "synced"; project: string; open: number; added: number; closed: number; reconciled: string[]; retriaged: Retriaged[] }
  /** The sync could not reach GitHub (or the project has no repository there); tried again next interval. */
  | { type: "sync_failed"; project: string; error: string };

export interface SchedulerStatus {
  running: { project: string; issue: number; runId?: string }[];
  /** Usage limit reached: nothing starts or continues before this time. */
  pausedUntil?: string;
  /** Projects whose queued issues wait for their start limit; `until` is unset when it is 0. */
  limited: { project: string; started: number; max: number; until?: string }[];
  /** `drain` finishes the runs it has and starts none; `now` interrupted them. */
  stopping?: "drain" | "now";
  /**
   * Audits going on, those asked for that wait for a slot, and the last one that could not start
   * (until the next starts), by project path.
   */
  audits: { project: string; path: string; state: "running" | "requested" | "failed"; error?: string }[];
}

export interface SchedulerOptions {
  /** Lease owner name; `work-<pid>-<random>` by default. */
  owner?: string;
  /** When this worker started: a stop request from before then is old. Defaults to construction time. */
  startedAt?: number;
  /** Runs this worker drives at once, across projects. */
  maxRuns?: number;
  projects?: () => RegistryEntry[];
  open?: (entry: RegistryEntry) => ProjectContext;
  drive?: DriveFn;
  now?: () => number;
  /** The project's config from its default branch. Cached here, since reading it fetches. */
  trustedConfig?: (ctx: ProjectContext) => FactoryConfig;
  /** Refreshes an issue from GitHub before its run starts or continues; closes and unqueues it when it was closed there. */
  fetchIssue?: (ctx: ProjectContext, number: number) => void;
  stopRequest?: () => StopRequest | undefined;
  run?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  github?: (project: Project) => GithubPort | undefined;
  audit?: AuditFn;
  /** A project's past audits, for `security.audit_schedule`; `listAudits` by default. */
  audits?: (ctx: ProjectContext) => Pick<AuditRecord, "status" | "started_at">[];
  /** `false`: never sync with GitHub, for tests of the rest that count what it reads. On by default. */
  sync?: boolean;
  /** Mirrors a project's issues from GitHub (`syncIssues` by default), every `github.poll_interval_sec`. */
  syncIssues?: (ctx: ProjectContext) => SyncResult;
  /** Finishes runs whose PR or issue was closed on GitHub, then sweeps; its lines (`reconcileAndSweep` by default). */
  reconcile?: (ctx: ProjectContext) => string[];
  answer?: AnswerFn;
  onEvent?: (event: SchedulerEvent) => void;
  tickMs?: number;
  /** For tests: how the usage-limit notification is sent. */
  notify?: NotifyDeps;
}

export const DEFAULT_MAX_RUNS = 3;
const TICK_MS = 5_000;
const CONFIG_TTL_MS = 5 * 60_000;
// Long enough not to spin on a run that keeps coming back stopped, short enough to retry the same day.
const COOLDOWN_MS = 30 * 60_000;
const RATE_LIMIT_BACKOFF_MS = 30 * 60_000;
const MIN_PAUSE_MS = 60_000;
// Audits are due weekly at most often, so an hourly look is plenty, and spares idle projects a fetch every tick.
const AUDIT_CHECK_MS = 60 * 60_000;
const WORKING: RunState[] = [...STAGES];

interface Opened {
  entry: RegistryEntry;
  ctx: ProjectContext;
  config?: { value: FactoryConfig; at: number } | { error: string; at: number };
  /** Its past audits, read again when one finishes or the cache runs out. */
  audits?: { value: Pick<AuditRecord, "status" | "started_at">[]; at: number };
  /** When to look again whether a scheduled audit is due: reading the schedule fetches the default branch. */
  auditCheckAt?: number;
  /** When to sync it with GitHub next; unset until the first sync, which is due straight away. */
  pollAt?: number;
  /** Why its last sync failed, so the same failure is said once, not every interval. */
  syncError?: string;
  /** Why reading what its queued issues depend on last failed, so it is said once. */
  blockersError?: string;
  /** Why reading its issues' sub-issues last failed, so it is said once. */
  hierarchyError?: string;
  /** Issues GitHub said are still blocked when they were about to start; asked about again at the next sync. */
  held?: Set<number>;
  /** The warnings of its last reconcile, so one that persists is said once. */
  syncWarnings?: Set<string>;
}

interface Auditing {
  project: string;
  controller: AbortController;
}

interface InFlight {
  project: Opened;
  issue: number;
  runId?: string;
  stop?: () => void;
}

interface Candidate {
  project: Opened;
  issue: number;
  /** The run to continue; a new start has none. */
  runId?: string;
}

export class Scheduler {
  private readonly owner: string;
  private readonly maxRuns: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly opened = new Map<string, Opened>();
  private readonly unopenable = new Set<string>();
  private readonly inFlight = new Map<string, InFlight>();
  private readonly cooldown = new Map<string, number>();
  /** Projects held by their start limit, by path, with what was last said about it. */
  private readonly limited = new Map<string, { project: string; limit: StartLimit }>();
  /** Audits going on, by project path. */
  private readonly auditing = new Map<string, Auditing>();
  /** Projects whose audit was asked for (`requestAudit`), by path, with their name. */
  private readonly auditRequested = new Map<string, string>();
  /** Why a project's last audit could not start, by path, until the next one does. */
  private readonly auditFailed = new Map<string, { project: string; error: string }>();
  /** Why checking a waiting run's issue for answers last failed, by project and issue, so it is said once. */
  private readonly answerErrors = new Map<string, string>();
  /** What each queued issue was last said to wait on, by project and issue. */
  private readonly saidWaiting = new Map<string, string>();
  private pausedUntil?: number;
  private stopping?: "drain" | "now";
  private wake?: () => void;

  constructor(private readonly options: SchedulerOptions = {}) {
    // The suffix keeps a new worker that reuses a dead one's pid from sharing its leases.
    this.owner = options.owner ?? `work-${process.pid}-${randomBytes(3).toString("hex")}`;
    this.maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
    this.now = options.now ?? Date.now;
    this.startedAt = options.startedAt ?? this.now();
  }

  status(): SchedulerStatus {
    return {
      running: [...this.inFlight.values()].map((f) => ({ project: f.project.ctx.project.name, issue: f.issue, runId: f.runId })),
      pausedUntil: this.pausedUntil === undefined ? undefined : new Date(this.pausedUntil).toISOString(),
      limited: [...this.limited.values()].map(({ project, limit }) => ({ project, started: limit.started, max: limit.max, until: limit.nextStartAt })),
      stopping: this.stopping,
      audits: [
        ...[...this.auditing].map(([path, a]) => ({ project: a.project, path, state: "running" as const })),
        ...[...this.auditRequested].filter(([path]) => !this.auditing.has(path)).map(([path, project]) => ({ project, path, state: "requested" as const })),
        ...[...this.auditFailed]
          .filter(([path]) => !this.auditing.has(path) && !this.auditRequested.has(path))
          .map(([path, f]) => ({ project: f.project, path, state: "failed" as const, error: f.error })),
      ],
    };
  }

  /**
   * Audit the project at `repoPath` once a slot is free, whatever its schedule and any cooldown: the
   * web app's "Run audit now". Returns why not, when it can't.
   */
  requestAudit(repoPath: string, name: string): string | undefined {
    if (this.stopping) return "The worker is stopping, so it starts no audits.";
    if (this.auditing.has(repoPath)) return "An audit of this project is already going on.";
    if (this.auditRequested.has(repoPath)) return "An audit of this project is already waiting for a free slot.";
    this.auditRequested.set(repoPath, name);
    this.auditFailed.delete(repoPath);
    const project = this.opened.get(repoPath);
    if (project) this.cooldown.delete(keyOf(project, "audit"));
    this.wake?.();
    return undefined;
  }

  /** Runs and audits going on: an audit takes a slot like a run. */
  private busy(): number {
    return this.inFlight.size + this.auditing.size;
  }

  /** Stop the audits going on; each records itself as cancelled, so a scheduled one runs again later. */
  private abortAudits(): number {
    this.auditRequested.clear();
    for (const audit of this.auditing.values()) audit.controller.abort();
    return this.auditing.size;
  }

  /** Start nothing more; the runs going on finish. */
  drain(): void {
    if (this.stopping) return;
    this.stopping = "drain";
    // An audit can take hours: draining stops it rather than waiting for it.
    this.abortAudits();
    this.emit({ type: "stopping", now: false, interrupted: 0 });
  }

  /**
   * Interrupt every run this worker drives, the way Ctrl+C does in `factory run`: kill its agents and
   * give its lease back, so it can be continued later. The caller exits afterwards: the drives
   * themselves are left behind, not awaited. Returns how many runs were interrupted.
   */
  stopNow(): number {
    if (this.stopping === "now") return 0;
    this.stopping = "now";
    let interrupted = 0;
    for (const flight of this.inFlight.values()) {
      // In-process, driveIssue hands out `stop` before it awaits anything. A run driven in a child
      // process reports it only once the child has started, so it is stopped then (see launch).
      interrupted++;
      flight.stop?.();
    }
    // Counted apart from the runs: "interrupted N runs" means runs that can be continued.
    this.abortAudits();
    this.emit({ type: "stopping", now: true, interrupted });
    return interrupted;
  }

  /** Pick and start runs, without waiting for them. Never throws: a worker that died here would leave its agents running. */
  tick(): void {
    try {
      this.pick();
    } catch (err) {
      this.emit({ type: "error", message: (err as Error).message ?? String(err) });
    }
  }

  private pick(): void {
    this.checkStopRequest();
    // A worker that is stopping is about to exit: syncing would only delay it.
    if (this.stopping) return;
    const now = this.now();
    const projects = this.openProjects();
    // Before the usage-limit pause: that pause is for Claude, not GitHub, so the backlog stays current
    // through it. A run sent back to triage meanwhile waits for the pause to end like any other.
    this.syncProjects(projects, now);
    if (this.pausedUntil !== undefined) {
      if (now < this.pausedUntil) return;
      this.pausedUntil = undefined;
      this.emit({ type: "resumed" });
    }
    this.reviewStartLimits(projects, now);
    if (this.busy() >= this.maxRuns) return;

    for (const candidate of [...this.recoveries(projects, now), ...this.newStarts(projects, now)]) {
      if (this.busy() >= this.maxRuns || this.pausedUntil !== undefined) return;
      if (this.inFlight.has(keyOf(candidate.project, candidate.issue))) continue;
      const config = this.config(candidate.project, now);
      if (!config) continue;
      if (this.runningIn(candidate.project, now) >= config.concurrency.max_runs) continue;
      if (!candidate.runId && this.heldByStartLimit(candidate.project, config, now)) continue;
      if (!this.stillOpen(candidate, now)) continue;
      this.launch(candidate);
    }
    // After the runs, which come first for the slots.
    this.pickAudits(projects, now);
  }

  /**
   * Every `github.poll_interval_sec` (from the default branch's config), per project, do what
   * `factory sync` and `factory status` do: sync the issues, then finish the runs whose PR or issue
   * was closed on GitHub and clean up. Then send back to triage the runs whose questions were
   * answered on GitHub. A failure is said and tried again next interval; it never throws.
   */
  private syncProjects(projects: Opened[], now: number): void {
    if (this.options.sync === false) return;
    for (const project of projects) {
      if (now < (project.pollAt ?? 0)) continue;
      // An unreadable config is said by config(), and its sync tried once it can be read.
      const config = this.config(project, now);
      if (!config) continue;
      project.pollAt = now + config.github.poll_interval_sec * 1000;
      try {
        this.syncProject(project, config);
      } catch (err) {
        this.syncFailed(project, err);
      }
    }
  }

  private syncProject(project: Opened, config: FactoryConfig): void {
    const { ctx } = project;
    const { store, project: row } = ctx;
    const openNumbers = () => new Set(store.listIssues({ project_id: row.id, state: "open" }).map((i) => i.number));
    const before = openNumbers();
    let synced: SyncResult;
    try {
      synced = (this.options.syncIssues ?? ((c: ProjectContext) => syncIssues(c.store, c.project, this.options.run)))(ctx);
    } catch (err) {
      // Reconciling asks the same GitHub: it waits for the next interval with the sync. What the queue
      // waits on is still read: a sync that keeps failing must not hold an issue whose blocker is done.
      this.syncFailed(project, err);
      this.refreshLinks(project);
      return;
    }
    project.syncError = undefined;
    this.refreshLinks(project);
    const added = [...openNumbers()].filter((n) => !before.has(n)).length;
    // The working-copy config, as `factory sync` and `factory status` use it.
    const reconcile =
      this.options.reconcile ??
      ((c: ProjectContext) => reportLines(reconcileAndSweep(c.store, c.project, c.config, { run: this.options.run, github: this.options.github?.(c.project) })));
    const lines = reconcile(ctx);
    // A warning that persists (GitHub unreachable for reconcile, a worktree that can't be removed) is
    // said once, not every interval; it is said again once it has cleared and comes back.
    const warnings = new Set(lines.filter((l) => l.startsWith("warning:")));
    const reconciled = lines.filter((l) => !warnings.has(l) || !project.syncWarnings?.has(l));
    project.syncWarnings = warnings;
    const retriaged = this.answeredRuns(project, config);
    this.emit({ type: "synced", project: row.name, open: synced.open, added, closed: synced.closed, reconciled, retriaged });
  }

  /** Read again how the issues are linked: sub-issues, and what the queue waits on, so one whose blocker is done starts. */
  private refreshLinks(project: Opened): void {
    const { store, project: row } = project.ctx;
    const unread = refreshHierarchy(store, row, () => this.port(project));
    if (unread !== undefined && project.hierarchyError !== unread) this.emit({ type: "notice", project: row.name, message: unread });
    project.hierarchyError = unread;
    project.held = undefined;
    // Not a failed sync: the issues are current, and each is asked about again before it starts.
    const reason = refreshQueueBlockers(store, row, () => this.port(project));
    if (reason !== undefined && project.blockersError !== reason) this.emit({ type: "skipped", project: row.name, reason });
    project.blockersError = reason;
    this.sayWaiting(project);
  }

  private sayWaiting(project: Opened): void {
    const { store, project: row } = project.ctx;
    // One with a run going on is past waiting, whatever still blocks it.
    const waiting = new Set(waitingToStart(store, row.id).map((i) => i.number));
    for (const issue of store.listIssues({ project_id: row.id })) {
      const key = keyOf(project, issue.number);
      const reason = waiting.has(issue.number) ? blockersText(issue.blockers) : undefined;
      if (reason === undefined) this.saidWaiting.delete(key);
      else if (this.saidWaiting.get(key) !== reason) {
        this.saidWaiting.set(key, reason);
        this.emit({ type: "waiting", project: row.name, issue: issue.number, reason });
      }
    }
  }

  private port(project: Opened): GithubPort {
    const row = project.ctx.project;
    return this.options.github?.(row) ?? ghPort(row, this.options.run);
  }

  private syncFailed(project: Opened, err: unknown): void {
    const error = (err as Error).message?.split("\n")[0] ?? String(err);
    // Said once, however many intervals it keeps failing the same way.
    if (project.syncError !== error) this.emit({ type: "sync_failed", project: project.ctx.project.name, error });
    project.syncError = error;
  }

  /**
   * Send back to triage the project's runs waiting for answers (`needs_info`) whose issue got a
   * comment since the questions were asked, from the issue's author or a trusted author. Triage reads
   * the issue's body, not its comments, so the answers are added to the body (`answerRun`). The
   * factory's own comments never count, whoever's account posted them: they carry its marker. A run
   * whose issue is not queued, or that lifted the hard rules (`unsafe`), is left to a person, as
   * recovery leaves it.
   */
  private answeredRuns(project: Opened, config: FactoryConfig): Retriaged[] {
    const { ctx } = project;
    const { store, project: row } = ctx;
    const retriaged: Retriaged[] = [];
    let github: GithubPort | undefined;
    for (const run of store.listRuns({ project_id: row.id, states: ["needs_info"] })) {
      if (run.issue_number === null || run.unsafe) continue;
      const issue = store.getIssue(row.id, run.issue_number);
      if (issue?.state !== "open" || !issue.queued_at) continue;
      const askedAt = Date.parse(store.listEvents(run.id).findLast((e) => e.to_state === "needs_info")?.created_at ?? "");
      if (Number.isNaN(askedAt)) continue;
      const key = keyOf(project, run.issue_number);
      try {
        github ??= this.port(project);
        const comments = github.issueComments(run.issue_number);
        const since = questionsPostedAt(comments, run.id, askedAt);
        const answers = comments.filter(
          (c) =>
            !c.factory &&
            Date.parse(c.createdAt) > since &&
            c.body.trim() !== "" &&
            // A deleted account is "ghost" whoever it was: it can't be told apart from the issue's author.
            c.author !== DELETED_ACCOUNT &&
            ((issue.author !== DELETED_ACCOUNT && c.author.toLowerCase() === issue.author.toLowerCase()) || isTrustedAuthor(config, c.author)),
        );
        this.answerErrors.delete(key);
        if (answers.length === 0) continue;
        const authors = [...new Set(answers.map((c) => c.author))];
        const source = `in a GitHub comment by ${authors.map((a) => `@${a}`).join(", ")}`;
        const answer =
          this.options.answer ??
          ((c: ProjectContext, runId: string, text: string, from: string) =>
            void answerRun(c, runId, { answer: text, source: from }, { run: this.options.run, github: this.options.github?.(c.project) }));
        answer(ctx, run.id, answers.map((c) => c.body.trim()).join("\n\n"), source);
        retriaged.push({ issue: run.issue_number, runId: run.id, authors });
      } catch (err) {
        const message = `could not check the issue for answers: ${(err as Error).message?.split("\n")[0] ?? String(err)}`;
        // Said once, however many intervals it keeps failing the same way.
        if (this.answerErrors.get(key) !== message) this.emit({ type: "notice", project: row.name, issue: run.issue_number, message });
        this.answerErrors.set(key, message);
      }
    }
    return retriaged;
  }

  /**
   * One audit at a time per worker, in a slot the runs left: an audit takes hours, so more would keep
   * queued issues waiting that long. It doesn't count against the project's `concurrency.max_runs`,
   * which is about runs on its worktrees.
   */
  private pickAudits(projects: Opened[], now: number): void {
    for (const path of this.auditRequested.keys()) {
      // A project taken off the list (or never opened) would otherwise stay "requested" for good.
      if (!projects.some((p) => p.entry.path === path)) this.auditRequested.delete(path);
    }
    if (this.auditing.size > 0) return;
    for (const project of projects) {
      if (this.busy() >= this.maxRuns || this.pausedUntil !== undefined) return;
      const path = project.entry.path;
      const requested = this.auditRequested.has(path);
      if (!requested) {
        if (this.cooling(project, "audit", now) || now < (project.auditCheckAt ?? 0)) continue;
        project.auditCheckAt = now + AUDIT_CHECK_MS;
        // An audit in the last week means none is due whatever the schedule: no need to fetch it.
        if (!auditDue(this.pastAudits(project, now), "weekly", now)) continue;
      }
      const config = this.config(project, now);
      if (!config) {
        if (requested) this.refuseAudit(project, project.config && "error" in project.config ? project.config.error : "could not read its config");
        continue;
      }
      // Read again, not from the cache: another process may have started or finished one meanwhile.
      project.audits = undefined;
      const past = this.pastAudits(project, now);
      if (past.some((a) => a.status === "running")) {
        if (requested) this.refuseAudit(project, "another process is auditing it");
        continue;
      }
      if (!requested && !auditDue(past, config.security.audit_schedule, now)) continue;
      this.launchAudit(project);
      return;
    }
  }

  private refuseAudit(project: Opened, error: string): void {
    const path = project.entry.path;
    this.auditRequested.delete(path);
    this.auditFailed.set(path, { project: project.ctx.project.name, error });
    this.emit({ type: "audit_failed", project: project.ctx.project.name, error });
  }

  private pastAudits(project: Opened, now: number): Pick<AuditRecord, "status" | "started_at">[] {
    if (!project.audits || now - project.audits.at >= CONFIG_TTL_MS) {
      project.audits = { value: (this.options.audits ?? ((ctx: ProjectContext) => listAudits(ctx.project)))(project.ctx), at: now };
    }
    return project.audits.value;
  }

  private launchAudit(project: Opened): void {
    const path = project.entry.path;
    const name = project.ctx.project.name;
    const controller = new AbortController();
    this.auditing.set(path, { project: name, controller });
    this.auditRequested.delete(path);
    this.auditFailed.delete(path);
    this.emit({ type: "audit_started", project: name });
    const audit: AuditFn = this.options.audit ?? ((ctx, signal) => auditProject(ctx, { run: this.options.run, signal }));
    let auditing: Promise<AuditRecord>;
    try {
      auditing = audit(project.ctx, controller.signal);
    } catch (err) {
      auditing = Promise.reject(err);
    }
    void auditing
      .then((record) => this.emit({ type: "audit_finished", project: name, status: record.status, findings: record.findings.length }))
      .catch((err: unknown) => {
        const error = (err as Error).message ?? String(err);
        this.auditFailed.set(path, { project: name, error });
        this.emit({ type: "audit_failed", project: name, error });
        this.coolDown(project, "audit", this.now());
      })
      .finally(() => {
        this.auditing.delete(path);
        project.audits = undefined;
        // The cooldown, not the hourly look, decides when a failed one is tried again.
        project.auditCheckAt = undefined;
        this.wake?.();
      });
  }

  /** Tick until stopped. Resolves `drained` once the runs it had are finished, or `interrupted` after `stopNow`. */
  run(signal?: AbortSignal): Promise<"drained" | "interrupted"> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      let done = false;
      const loop = () => {
        if (done) return;
        if (signal?.aborted) this.stopNow();
        this.tick();
        // Interrupted drives are left behind, but aborted audits are waited for: they remove their worktree.
        if ((this.stopping === "now" && this.auditing.size === 0) || (this.stopping === "drain" && this.busy() === 0)) {
          done = true;
          this.wake = undefined;
          return resolve(this.stopping === "now" ? "interrupted" : "drained");
        }
        timer = setTimeout(loop, this.options.tickMs ?? TICK_MS);
      };
      // A run that finishes frees a slot: look again straight away rather than at the next tick.
      this.wake = () => {
        if (done) return;
        clearTimeout(timer);
        timer = setTimeout(loop, 0);
      };
      signal?.addEventListener("abort", () => this.wake?.(), { once: true });
      loop();
    });
  }

  private checkStopRequest(): void {
    if (this.stopping === "now") return;
    const request = (this.options.stopRequest ?? readStopRequest)();
    if (!request || request.at <= this.startedAt) return;
    if (request.now) this.stopNow();
    else this.drain();
  }

  private openProjects(): Opened[] {
    const result: Opened[] = [];
    for (const entry of (this.options.projects ?? listRegistered)()) {
      const known = this.opened.get(entry.path);
      if (known) {
        result.push(known);
        continue;
      }
      try {
        const opened = { entry, ctx: (this.options.open ?? openRegisteredProject)(entry) };
        this.opened.set(entry.path, opened);
        this.unopenable.delete(entry.path);
        result.push(opened);
      } catch (err) {
        // Reported once, tried again every tick: it may be set up later.
        if (!this.unopenable.has(entry.path)) this.emit({ type: "skipped", project: entry.name, reason: (err as Error).message });
        this.unopenable.add(entry.path);
      }
    }
    return result;
  }

  /** Working runs of a queued issue that nobody holds and nobody paused, oldest first. */
  private recoveries(projects: Opened[], now: number): Candidate[] {
    const nowIso = new Date(now).toISOString();
    const found: { candidate: Candidate; updated: string }[] = [];
    for (const project of projects) {
      const { store, project: row } = project.ctx;
      for (const run of store.listRuns({ project_id: row.id, states: WORKING })) {
        if (run.issue_number === null || this.cooling(project, run.issue_number, now)) continue;
        // A person paused it (`factory pause`): it waits for them to unpause it, whatever its lease says.
        if (run.paused_at !== null) continue;
        if (run.lease_owner !== null && run.lease_expires_at !== null && run.lease_expires_at >= nowIso) continue;
        if (!store.getIssue(row.id, run.issue_number)?.queued_at) continue;
        // Hard rules were lifted for a person watching that run; carrying on without them would be unattended.
        if (run.unsafe) continue;
        found.push({ candidate: { project, issue: run.issue_number, runId: run.id }, updated: run.updated_at });
      }
    }
    // Runs updated in the same millisecond go by issue number, not in whatever order the store lists them.
    return found.sort((a, b) => compare(a.updated, b.updated) || a.candidate.issue - b.candidate.issue).map((f) => f.candidate);
  }

  /**
   * Queued issues with no run since they were queued and nothing they wait on, by priority and then in
   * queue order. A run that failed, was rejected or cancelled leaves its issue queued: starting it
   * again would repeat it forever.
   */
  private newStarts(projects: Opened[], now: number): Candidate[] {
    const found: { candidate: Candidate; issue: Issue }[] = [];
    for (const project of projects) {
      for (const issue of readyToStart(project.ctx.store, project.ctx.project.id)) {
        if (!this.cooling(project, issue.number, now) && !project.held?.has(issue.number)) found.push({ candidate: { project, issue: issue.number }, issue });
      }
    }
    return found.sort((a, b) => byStartOrder(a.issue, b.issue)).map((f) => f.candidate);
  }

  /**
   * Looks again at every project held by its start limit, even on a tick that starts nothing (the
   * worker is full), so what it says stays true: a project that has gone, or has nothing left waiting
   * to start, is no longer held, and one whose window has moved on is let go.
   */
  private reviewStartLimits(projects: Opened[], now: number): void {
    for (const [key, held] of this.limited) {
      const project = projects.find((p) => p.entry.path === key);
      const config = project && this.config(project, now);
      if (!project || !config || readyToStart(project.ctx.store, project.ctx.project.id).length === 0) {
        this.limited.delete(key);
        continue;
      }
      if (!atStartLimit(startLimit(project.ctx.store, project.ctx.project.id, config.github.max_starts_per_day, now))) {
        this.limited.delete(key);
        this.emit({ type: "unlimited", project: held.project });
      }
    }
  }

  /**
   * Whether the project's start limit holds its new runs back. Said once when it starts holding (and
   * again if the time it lifts changes), and once when it lets them go, so the queue never just
   * stops without a word.
   */
  private heldByStartLimit(project: Opened, config: FactoryConfig, now: number): boolean {
    const { store, project: row } = project.ctx;
    const limit = startLimit(store, row.id, config.github.max_starts_per_day, now);
    const key = project.entry.path;
    const held = this.limited.get(key);
    if (!atStartLimit(limit)) {
      if (held) {
        this.limited.delete(key);
        this.emit({ type: "unlimited", project: row.name });
      }
      return false;
    }
    if (!held || held.limit.nextStartAt !== limit.nextStartAt) {
      this.emit({ type: "limited", project: row.name, started: limit.started, max: limit.max, until: limit.nextStartAt });
    }
    this.limited.set(key, { project: row.name, limit });
    return true;
  }

  private stillOpen(candidate: Candidate, now: number): boolean {
    const { store, project: row } = candidate.project.ctx;
    // The local copy may be stale: work on an issue closed on GitHub since the last sync must stop.
    try {
      (this.options.fetchIssue ?? ((ctx, n) => fetchIssue(ctx.store, ctx.project, n, this.options.run)))(candidate.project.ctx, candidate.issue);
      // Queued or edited since the last sync, or a blocker reopened. A run going on is past waiting.
      if (!candidate.runId) {
        // Sub-issues added since the last sync make it an epic, which is never run itself.
        refreshHierarchy(store, row, () => this.port(candidate.project), [candidate.issue]);
        if (store.epics(row.id).has(candidate.issue)) {
          this.emit({ type: "skipped", project: row.name, issue: candidate.issue, reason: "it has sub-issues now; queue it again to queue those" });
          return false;
        }
        const failed = refreshBlockers(store, row, [candidate.issue], this.port(candidate.project)).get(candidate.issue);
        if (failed) {
          this.coolDown(candidate.project, candidate.issue, now);
          this.emit({ type: "skipped", project: row.name, issue: candidate.issue, reason: `could not tell what it depends on: ${failed}` });
          return false;
        }
      }
    } catch (err) {
      this.coolDown(candidate.project, candidate.issue, now);
      this.emit({ type: "skipped", project: row.name, issue: candidate.issue, reason: `could not fetch it: ${(err as Error).message.split("\n")[0]}` });
      return false;
    }
    const issue = store.getIssue(row.id, candidate.issue);
    if (issue?.state !== "open" || issue.queued_at === null) return false;
    if (candidate.runId || issue.blockers.length === 0) return true;
    // Its blocker may be closed here but not on GitHub, so it would be asked about at every tick.
    if (this.options.sync !== false) (candidate.project.held ??= new Set()).add(candidate.issue);
    this.sayWaiting(candidate.project);
    return false;
  }

  /** Runs in the project this worker drives, plus those other processes hold a live lease on. */
  private runningIn(project: Opened, now: number): number {
    const nowIso = new Date(now).toISOString();
    const ours = [...this.inFlight.values()].filter((f) => f.project === project).length;
    const others = project.ctx.store
      .listRuns({ project_id: project.ctx.project.id, states: WORKING })
      .filter((r) => r.lease_owner !== null && r.lease_owner !== this.owner && r.lease_expires_at !== null && r.lease_expires_at >= nowIso);
    return ours + others.length;
  }

  /**
   * Read a project's config again on the next tick rather than after the cache runs out: its
   * settings were just changed on the default branch.
   */
  forgetConfig(repoPath: string): void {
    const project = this.opened.get(repoPath);
    if (project) project.config = undefined;
    this.wake?.();
  }

  private config(project: Opened, now: number): FactoryConfig | undefined {
    const cached = project.config;
    if (!cached || now - cached.at >= CONFIG_TTL_MS) {
      try {
        const read = this.options.trustedConfig ?? ((ctx: ProjectContext) => trustedConfig(ctx.project, ctx.config, this.options.run));
        project.config = { value: read(project.ctx), at: now };
      } catch (err) {
        const reason = `could not read its config from the default branch: ${(err as Error).message.split("\n")[0]}`;
        if (!cached || !("error" in cached)) this.emit({ type: "skipped", project: project.ctx.project.name, reason });
        project.config = { error: reason, at: now };
      }
    }
    return "value" in project.config! ? project.config.value : undefined;
  }

  private launch(candidate: Candidate): void {
    const { project, issue, runId } = candidate;
    const recovered = runId !== undefined;
    const name = project.ctx.project.name;
    const key = keyOf(project, issue);
    const flight: InFlight = { project, issue };
    this.inFlight.set(key, flight);
    const events = new FactoryEvents();
    events.on((event) => this.emit({ type: "run", project: name, issue, event }));
    const drive = this.options.drive ?? driveIssue;
    // Never re-triage here: only a person, or an answer on GitHub (see answeredRuns), says the questions were answered.
    const options: DriveOptions = { runId, retriage: false };
    const deps: DriveDeps = {
      owner: this.owner,
      run: this.options.run,
      env: this.options.env,
      github: this.options.github?.(project.ctx.project),
      events,
      onNotice: (notice) => {
        if (notice.type === "started") {
          flight.runId = notice.run.id;
          flight.stop = notice.stop;
          this.emit({ type: "started", project: name, issue, run: notice.run, recovered });
          // Interrupted before its drive got going (a child process still starting up).
          if (this.stopping === "now") notice.stop();
        } else if (notice.type === "no_checks") {
          this.emit({ type: "notice", project: name, issue, message: "no checks are configured on the default branch; the quality gate only scans for secrets" });
        }
      },
    };
    let driving: Promise<Driven>;
    try {
      driving = drive(project.ctx, issue, options, deps);
    } catch (err) {
      driving = Promise.reject(err);
    }
    void driving
      .then(({ outcome, run }) => {
        this.emit({ type: "finished", project: name, issue, run, outcome });
        // The merge closed its issue on GitHub: sync now, so what waits on it starts at the next tick.
        if (outcome.kind === "finished" && outcome.state === "done") project.pollAt = undefined;
        if (outcome.kind === "rate_limited") this.pause(outcome.resetsAt, project, issue);
        // A paused run waits for its unpause, not for a cooldown: unpaused, it continues at the next tick.
        if (outcome.kind === "stopped" && !outcome.paused) this.coolDown(project, issue, this.now());
      })
      .catch((err: unknown) => {
        this.emit({ type: "failed", project: name, issue, error: (err as Error).message ?? String(err) });
        this.coolDown(project, issue, this.now());
      })
      .finally(() => {
        this.inFlight.delete(key);
        this.wake?.();
      });
  }

  /** One account: a usage limit stops every start and continuation until it resets. */
  private pause(resetsAt: string | undefined, project: Opened, issue: number): void {
    const now = this.now();
    const reset = resetsAt ? Date.parse(resetsAt) : NaN;
    const until = Number.isNaN(reset) || reset <= now ? now + RATE_LIMIT_BACKOFF_MS : Math.max(reset, now + MIN_PAUSE_MS);
    if (this.pausedUntil !== undefined && this.pausedUntil >= until) return;
    this.pausedUntil = until;
    const iso = new Date(until).toISOString();
    this.emit({ type: "paused", until: iso });
    // Once per pause, however many runs hit the limit: to the targets of the project whose run did.
    const notify = this.config(project, now)?.notify;
    if (!notify?.targets.length) return;
    const name = project.ctx.project.name;
    void notifyAll(notify, pausedNotification(project.ctx.project, iso), this.options.notify).then((sent) => {
      for (const { target, error } of sent) {
        if (error) this.emit({ type: "notice", project: name, issue, message: `notification to ${target} failed: ${error}` });
      }
    });
  }

  private coolDown(project: Opened, issue: number | "audit", now: number): void {
    this.cooldown.set(keyOf(project, issue), now + COOLDOWN_MS);
  }

  private cooling(project: Opened, issue: number | "audit", now: number): boolean {
    const until = this.cooldown.get(keyOf(project, issue));
    return until !== undefined && now < until;
  }

  private emit(event: SchedulerEvent): void {
    this.options.onEvent?.(event);
  }
}

/** How GitHub names the author of anything a deleted account wrote. */
const DELETED_ACCOUNT = "ghost";
// The questions are posted seconds before the run moves into needs_info; much further apart, the
// comment found is another round's.
const QUESTIONS_SKEW_MS = 10 * 60_000;

/**
 * Since when a comment answers the run's latest questions, on GitHub's clock: when its questions
 * comment (`<!-- factory:<runId>:...-questions -->`) was posted, so the local clock's skew doesn't
 * matter. When that comment is missing (posting it failed) or is not near `askedAt` (another round's),
 * `askedAt`, the local time the run moved into needs_info.
 */
function questionsPostedAt(comments: IssueComment[], runId: string, askedAt: number): number {
  const prefix = `${FACTORY_MARKER_PREFIX}${runId}:`;
  // The latest: an earlier one near askedAt is the previous round's, answered already. Someone pasting
  // the marker can at worst move this later by the window, delaying an answer; never let one in.
  const questions = comments
    .filter((c) => {
      const body = c.body.trimStart();
      return c.factory && body.startsWith(prefix) && /^[\w-]+-questions -->/.test(body.slice(prefix.length));
    })
    .at(-1);
  const posted = questions ? Date.parse(questions.createdAt) : NaN;
  return !Number.isNaN(posted) && Math.abs(posted - askedAt) <= QUESTIONS_SKEW_MS ? posted : askedAt;
}

function keyOf(project: Opened, issue: number | "audit"): string {
  return `${project.entry.path}#${issue}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
