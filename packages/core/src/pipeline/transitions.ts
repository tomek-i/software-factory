import {
  STAGES,
  isTerminal,
  type FactoryConfig,
  type ParsedVerdict,
  type RunState,
  type Stage,
  type VerdictKind,
} from "@factory/shared";
import type { IssueState, PullRequestState } from "../github/port.js";
import type { Run, RunEvent, RunPatch, StatePatch, Store } from "../store/store.js";
import { findingsFingerprint } from "./fingerprint.js";
import { MAX_SETTLER_ROUNDS, settlerRounds, type Settled, type SettledLoop } from "./settled.js";

/**
 * Forward edges of the pipeline. Every non-terminal state may additionally move to needs_human,
 * failed or cancelled. Leaving needs_human is only possible through RunMachine.resume (a human).
 */
const FORWARD: Partial<Record<RunState, readonly RunState[]>> = {
  intake: ["triage"],
  // triage -> build skips the spec critic when its gate is set to always.
  triage: ["refine", "critic", "build", "rejected", "needs_info"],
  refine: ["critic", "needs_info"],
  // needs_info: the critic has questions only the issue's author can answer.
  critic: ["refine", "build", "rejected", "needs_info"],
  build: ["gate"],
  gate: ["review", "build"],
  review: ["build", "capture"],
  capture: ["pr"],
  pr: ["merge"],
  merge: ["learn", "build"],
  learn: ["done"],
  needs_info: ["triage", "rejected"],
};

const ALWAYS_ALLOWED: readonly RunState[] = ["needs_human", "failed", "cancelled"];

/** Targets reachable with RunMachine.transition (automatic moves). */
export function allowedTargets(from: RunState): RunState[] {
  if (isTerminal(from) || from === "needs_human") return [];
  return [...(FORWARD[from] ?? []), ...ALWAYS_ALLOWED];
}

/**
 * Stages a human may resume a parked run into: back to any stage up to where it was parked, or
 * onward along one of that stage's own edges. That lets a human approve a gate (move on) or send
 * work back, but never jump over stages.
 */
export function resumeTargets(run: Pick<Run, "parked_from">): RunState[] {
  const parked = run.parked_from && STAGES.includes(run.parked_from as Stage) ? (run.parked_from as Stage) : "intake";
  const back = STAGES.slice(0, STAGES.indexOf(parked) + 1);
  const onward = (FORWARD[parked] ?? []).filter((s) => STAGES.includes(s as Stage));
  return [...new Set<RunState>([...back, ...onward, "rejected", "cancelled"])];
}

/** The working stages a human sends work back to with a message, in pipeline order. */
const SEND_BACK: readonly RunState[] = ["refine", "build", "review"];

/**
 * Where a run waiting at a gate can be sent back to besides approving or rejecting it: the working
 * stages before the one it waits in. A subset of resumeTargets, so RunMachine.resume allows each.
 */
export function sendBackTargets(run: Pick<Run, "parked_from">): RunState[] {
  const parked = run.parked_from && STAGES.includes(run.parked_from as Stage) ? STAGES.indexOf(run.parked_from as Stage) : 0;
  return resumeTargets(run).filter((s) => SEND_BACK.includes(s) && STAGES.indexOf(s as Stage) < parked);
}

/** Facts about the run's worktree and output files, injected so guards stay testable. */
export interface Evidence {
  verdict<K extends VerdictKind>(kind: K): ParsedVerdict<K>;
  /** Review verdicts of the current round, one per lens. */
  reviews(): ParsedVerdict<"review">[];
  /**
   * Fingerprint of this round's quality-gate failure (gateFingerprint). Without it a failed gate
   * still loops, but stalls cannot be detected.
   */
  gateFingerprint?(): string;
  /**
   * Fingerprint of why the merge stage sent the run back (resyncFingerprint): the files that
   * conflicted, the quality gate's failure after the merge, or the open feedback on the PR. Without
   * it the run still loops, but stalls cannot be detected.
   */
  resyncFingerprint?(): string;
  /** The run's pull request as GitHub sees it now. */
  pullRequest?(): PullRequestState;
  /** The latest spec round (spec-N/) that has the file, 0 when none. Without it the critic's round is not checked. */
  specRound?(file: "refine.md" | "critic.md"): number;
  git: {
    head(): string;
    isClean(): boolean;
    commitsAhead(): number;
    isPushed(): boolean;
  };
}

interface GuardContext {
  run: Run;
  /** The settler granted one round past the loop's cap. */
  settled: boolean;
  config: FactoryConfig;
  evidence: Evidence;
}

type Guard = (ctx: GuardContext) => string[];

/**
 * Loop caps count total attempts: max_build_iterations 5 means at most 5 builds (the first plus
 * 4 rebuilds). The counters store how many times the loop has gone round again.
 */
function capProblem(again: number, max: number, what: string, settled = false): string[] {
  return !settled && again + 1 >= max ? [`${what} cap reached (${max})`] : [];
}

function cleanAndPushed(evidence: Evidence): string[] {
  const problems: string[] = [];
  if (!evidence.git.isClean()) problems.push("worktree has uncommitted changes");
  if (!evidence.git.isPushed()) problems.push("branch is not pushed to origin");
  return problems;
}

function checksOnHead(evidence: Evidence, expected: "PASS" | "FAIL"): string[] {
  const checks = evidence.verdict("checks").header;
  const problems: string[] = [];
  if (checks.GATE !== expected) problems.push(`quality gate result is ${checks.GATE}, expected ${expected}`);
  const head = evidence.git.head();
  if (checks.COMMIT !== head) problems.push(`gate ran on ${checks.COMMIT.slice(0, 7)} but HEAD is ${head.slice(0, 7)}`);
  return problems;
}

/** Reviews are done when every lens passed, or the verifier refuted every blocking finding. */
function reviewsClear(evidence: Evidence): string[] {
  const reviews = evidence.reviews();
  if (reviews.length === 0) return ["no review results for this round"];
  if (reviews.every((r) => r.header.VERDICT === "PASS")) return [];
  return evidence.verdict("verify").header.VERDICT === "NONE_CONFIRMED"
    ? []
    : ["reviews requested changes and the verifier confirmed findings"];
}

/** Evidence each automatic edge must show. Returns problems; empty means allowed. */
const GUARDS: Partial<Record<`${RunState}->${RunState}`, Guard>> = {
  "triage->refine": ({ evidence }) => triageApproved(evidence),
  // An INCOMPLETE issue is refined before anyone judges or builds it.
  "triage->critic": ({ evidence }) => [...triageApproved(evidence), ...triageReady(evidence)],
  // Skipping the critic is only for a gate set to always.
  "triage->build": ({ config, evidence }) => [
    ...triageApproved(evidence),
    ...triageReady(evidence),
    ...(config.gates.critic === "always" ? [] : [`the spec critic gate is ${config.gates.critic}, not always`]),
  ],
  // With the gate set to always no critic runs, so there is no verdict to show.
  "critic->build": ({ config, evidence }) => {
    if (config.gates.critic === "always") return [];
    if (evidence.verdict("critic").header.VERDICT !== "ACCEPT") return ["spec critic did not ACCEPT"];
    // An ACCEPT of an earlier round says nothing about a spec refine wrote since.
    const judged = evidence.specRound?.("critic.md") ?? 0;
    const refined = evidence.specRound?.("refine.md") ?? 0;
    return judged >= refined ? [] : [`the spec critic accepted spec round ${judged}, but refine has written round ${refined} since`];
  },
  "critic->refine": ({ run, config, evidence }) => [
    ...(evidence.verdict("critic").header.VERDICT === "REVISE" ? [] : ["spec critic did not ask to REVISE"]),
    ...capProblem(run.critic_rounds, config.loops.max_critic_rounds, "spec critic round"),
  ],
  "build->gate": ({ evidence }) => {
    const build = evidence.verdict("build").header;
    const problems: string[] = [];
    if (build.STATUS !== "READY") problems.push("builder did not report STATUS: READY");
    if (build.COMMIT !== evidence.git.head()) problems.push("builder's report is for a different commit than HEAD");
    if (evidence.git.commitsAhead() < 1) problems.push("branch has no commits ahead of the base branch");
    return [...problems, ...cleanAndPushed(evidence)];
  },
  "gate->review": ({ evidence }) => [...checksOnHead(evidence, "PASS"), ...cleanAndPushed(evidence)],
  "gate->build": ({ run, config, evidence, settled }) => [
    ...checksOnHead(evidence, "FAIL"),
    ...capProblem(run.build_iterations, config.loops.max_build_iterations, "build iteration", settled),
  ],
  "review->build": ({ run, config, evidence, settled }) => [
    ...(evidence.verdict("verify").header.VERDICT === "CONFIRMED" ? [] : ["no confirmed findings to fix"]),
    ...capProblem(run.review_rounds, config.loops.max_review_rounds, "review round", settled),
  ],
  // Reviews must be clear and must have looked at exactly the commit that passed the gate.
  "review->capture": ({ evidence }) => [
    ...reviewsClear(evidence),
    ...checksOnHead(evidence, "PASS"),
    ...cleanAndPushed(evidence),
  ],
  "pr->merge": ({ evidence }) => cleanAndPushed(evidence),
  // Only GitHub saying the run's own PR is merged ends the merge stage.
  "merge->learn": ({ run, evidence }) => {
    const pr = evidence.pullRequest?.();
    if (!pr) return ["no pull request state"];
    if (pr.number !== run.pr_number) return [`PR #${pr.number} is not the run's PR (#${run.pr_number ?? "none"})`];
    return pr.state === "merged" ? [] : [`PR #${pr.number} is ${pr.state}, not merged`];
  },
  // A failed re-sync (conflict, failing re-gate) or open feedback on the PR is no review finding, so it has its own cap.
  "merge->build": ({ run, config, settled }) => capProblem(run.resync_rounds, config.loops.max_resyncs, "re-sync round", settled),
};

type Edge = `${RunState}->${RunState}`;

/** A loop edge that sends work back to the builder, and how to tell one failure from another. */
interface LoopSpec {
  /** Names the repeated failure, e.g. "quality gate failed the same way in rounds 2 and 3". */
  describe: (rounds: string, fingerprint: string) => string;
  /** Output file of a round, relative to the run folder; the fingerprint tells which kind of failure it was. */
  file: (round: number, fingerprint: string) => string;
  /** The round that just failed (the move bumps the counter). */
  round: (run: Run) => number;
  fingerprint: (evidence: Evidence) => string | undefined;
}

const LOOPS: Partial<Record<Edge, LoopSpec>> = {
  "gate->build": {
    describe: (rounds) => `quality gate failed the same way in rounds ${rounds}`,
    file: (round) => `round-${round}/checks.md`,
    round: (run) => run.round,
    fingerprint: (evidence) => evidence.gateFingerprint?.(),
  },
  "review->build": {
    describe: (rounds) => `the verifier confirmed the same findings in review rounds ${rounds}`,
    file: (round) => `round-${round}/verify.md`,
    round: (run) => run.round,
    fingerprint: (evidence) => findingsFingerprint(evidence.verdict("verify").findings),
  },
  "merge->build": {
    describe: (rounds, fingerprint) =>
      fingerprint.startsWith("feedback:")
        ? `the same review threads and failed checks were still open on the PR in rounds ${rounds}`
        : `bringing in the default branch failed the same way in rounds ${rounds}`,
    file: (round, fingerprint) =>
      `round-${round}/resync/${fingerprint.startsWith("conflict:") ? "conflicts.md" : fingerprint.startsWith("feedback:") ? "feedback.md" : "checks.md"}`,
    round: (run) => run.round,
    fingerprint: (evidence) => evidence.resyncFingerprint?.(),
  },
};

interface LoopFailure {
  fingerprint: string;
  round: number;
}

/** A loop that failed the same way twice in a row. */
export interface Stall {
  edge: Edge;
  fingerprint: string;
  rounds: [number, number];
  /** Both rounds' output files, relative to the run folder. */
  files: [string, string];
  /** "stalled: ..." naming both rounds; also the problem the refused move reports. */
  reason: string;
}

/** This round's failure on a loop edge; undefined when it cannot be fingerprinted (no stall check then). */
function loopFailure(spec: LoopSpec, run: Run, evidence: Evidence): LoopFailure | undefined {
  try {
    const fingerprint = spec.fingerprint(evidence);
    return fingerprint === undefined ? undefined : { fingerprint, round: spec.round(run) };
  } catch {
    return undefined; // the guard already reports evidence it cannot read
  }
}

/**
 * The failure the builder was last sent back with, if it came through the same loop edge. Walking
 * back, a human resume or any other way back to build ends the search: "in a row" means the builder
 * got the same failure twice with nothing else in between.
 */
function previousFailure(events: RunEvent[], edge: Edge): LoopFailure | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.from_state === "needs_human") return undefined;
    if (event.to_state !== "build") continue;
    if (`${event.from_state}->${event.to_state}` !== edge) return undefined;
    const data = event.data as { fingerprint?: unknown; round?: unknown } | null;
    return typeof data?.fingerprint === "string" && typeof data.round === "number"
      ? { fingerprint: data.fingerprint, round: data.round }
      : undefined;
  }
  return undefined;
}

function stallOf(events: RunEvent[], edge: Edge, spec: LoopSpec, current: LoopFailure): Stall | undefined {
  const previous = previousFailure(events, edge);
  if (!previous || previous.fingerprint !== current.fingerprint) return undefined;
  const rounds: [number, number] = [previous.round, current.round];
  const files: [string, string] = [spec.file(previous.round, previous.fingerprint), spec.file(current.round, current.fingerprint)];
  return {
    edge,
    fingerprint: current.fingerprint,
    rounds,
    files,
    reason: `stalled: ${spec.describe(`${rounds[0]} and ${rounds[1]}`, current.fingerprint)} (see ${files[0]} and ${files[1]})`,
  };
}

/** Event data of a loop move: the caller's data plus the failure's fingerprint and round. */
function withLoopData(data: unknown, loop: LoopFailure): unknown {
  if (data === undefined || data === null) return { ...loop };
  if (typeof data === "object" && !Array.isArray(data)) return { ...data, ...loop };
  return { data, ...loop };
}

function triageApproved(evidence: Evidence): string[] {
  return evidence.verdict("triage").header.DECISION === "APPROVE" ? [] : ["triage did not APPROVE"];
}

function triageReady(evidence: Evidence): string[] {
  return evidence.verdict("triage").header.READINESS === "READY" ? [] : ["triage rated the issue INCOMPLETE"];
}

/** Counters bumped when a loop goes round again. Always applied after any caller patch. */
function loopPatch(run: Run, from: RunState, to: RunState): StatePatch {
  if (to === "gate") return { round: run.round + 1 };
  if (from === "gate" && to === "build") return { build_iterations: run.build_iterations + 1 };
  if (from === "review" && to === "build") return { review_rounds: run.review_rounds + 1 };
  if (from === "merge" && to === "build") return { resync_rounds: run.resync_rounds + 1 };
  if (from === "critic" && to === "refine") return { critic_rounds: run.critic_rounds + 1 };
  // The author answered: triage reads a changed issue, so its spec gets a fresh round budget.
  if (from === "needs_info" && to === "triage") return { critic_rounds: 0 };
  return {};
}

export class TransitionError extends Error {
  constructor(
    readonly runId: string,
    readonly from: RunState,
    readonly to: RunState,
    readonly problems: string[],
    /** Set when the move was refused because the loop failed the same way twice in a row. */
    readonly stall?: Stall,
  ) {
    super(`cannot move ${runId} from ${from} to ${to}: ${problems.join("; ")}`);
    this.name = "TransitionError";
  }
}

export interface TransitionOptions {
  reason: string;
  evidence?: Evidence;
  data?: unknown;
  patch?: RunPatch;
  /** Worker holding the run's lease. Required when the run is leased. */
  owner?: string;
  /** The settler's decision to go round this loop once more: lifts its cap and the stall for this move only. */
  settled?: Settled;
}

export interface ResumeOptions {
  /** Why the human made this call. Required, and stored as a decision. */
  comment: string;
  /** Give the loops a fresh budget (the human is granting more attempts). */
  resetLoops?: boolean;
  owner?: string;
  commitSha?: string;
  /** More facts about the decision for the resume event, e.g. the alert a human dismissed. */
  data?: Record<string, unknown>;
}

/**
 * The only code allowed to change a run's state.
 *
 * Evidence is gathered before the write (it shells out to git), then the state change is a
 * compare-and-set inside an IMMEDIATE transaction: if another writer moved the run in the
 * meantime, the change is refused instead of being applied on stale facts.
 */
export class RunMachine {
  constructor(
    private readonly store: Store,
    private readonly config: FactoryConfig,
  ) {}

  /** Automatic move along a pipeline edge, guarded by evidence. */
  transition(runId: string, to: RunState, options: TransitionOptions): Run {
    const run = this.load(runId);
    const from = run.state;
    this.checkLease(run, to, options.owner);

    if (from === "needs_human") {
      throw new TransitionError(runId, from, to, ["a parked run can only be resumed by a human (RunMachine.resume)"]);
    }
    if (!allowedTargets(from).includes(to)) {
      throw new TransitionError(runId, from, to, [`no edge from ${from} to ${to}`]);
    }

    const edge: Edge = `${from}->${to}`;
    const guard = GUARDS[edge];
    let loop: LoopFailure | undefined;
    const { settled } = options;
    if (settled) {
      if (!LOOPS[edge] || settled.loop !== from) throw new TransitionError(runId, from, to, ["the settler only grants another round of the loop that stopped"]);
      this.checkSettlerRounds(run, to, settled.loop);
    }
    if (guard) {
      if (!options.evidence) throw new TransitionError(runId, from, to, ["evidence is required for this move"]);
      const problems = runGuard(guard, { run, config: this.config, evidence: options.evidence, settled: settled !== undefined });
      const spec = LOOPS[edge];
      loop = spec && loopFailure(spec, run, options.evidence);
      const stall = !settled && spec && loop && stallOf(this.store.listEvents(runId), edge, spec, loop);
      // Listed first: when the cap applies in the same round, the stall is the better reason.
      if (stall) problems.unshift(stall.reason);
      if (problems.length) throw new TransitionError(runId, from, to, problems, stall || undefined);
    }

    const patch: StatePatch = {
      ...options.patch,
      ...(to === "needs_human" ? { parked_from: from } : {}),
      ...releaseIfTerminal(to),
      ...loopPatch(run, from, to),
    };
    // The fingerprint goes into the loop's event, so stall detection survives a restarted worker.
    const data = loop ? withLoopData(options.data, loop) : options.data;
    return this.commit(run, to, patch, () => this.store.appendEvent(runId, from, to, options.reason, data));
  }

  /**
   * The settler's other two moves out of a stopped loop: back to a stage before the builder's, as far
   * as a human could send it, or (`to` the stage it is in) on with what it accepted. The loop
   * counters stay, so the cap still binds when the run comes back.
   */
  settle(runId: string, to: RunState, settled: Settled, options: { reason: string; owner?: string }): Run {
    const run = this.load(runId);
    const from = run.state;
    this.checkLease(run, to, options.owner);
    if (from !== settled.loop) throw new TransitionError(runId, from, to, [`the ${settled.loop} loop is not what stopped`]);
    const allowed = settled.decision === "ACCEPT" ? from === "merge" && to === from : to !== "build" && sendBackTargets({ parked_from: from }).includes(to);
    if (!allowed) throw new TransitionError(runId, from, to, [`the settler cannot move a run from ${from} to ${to}`]);
    this.checkSettlerRounds(run, to, settled.loop);
    return this.commit(run, to, {}, () => this.store.appendEvent(runId, from, to, options.reason, { settled }));
  }

  private checkSettlerRounds(run: Run, to: RunState, loop: SettledLoop): void {
    if (settlerRounds(this.store.listEvents(run.id), loop) >= MAX_SETTLER_ROUNDS) {
      throw new TransitionError(run.id, run.state, to, [`the settler already had its ${MAX_SETTLER_ROUNDS} rounds on the ${loop} loop`]);
    }
  }

  /** A human resolves a parked run: approve it onward, send it back, reject or cancel it. */
  resume(runId: string, to: RunState, options: ResumeOptions): Run {
    const run = this.load(runId);
    const from = run.state;
    this.checkLease(run, to, options.owner);

    if (from !== "needs_human") throw new TransitionError(runId, from, to, ["run is not waiting for a human"]);
    if (!options.comment.trim()) throw new TransitionError(runId, from, to, ["a comment explaining the decision is required"]);
    if (!resumeTargets(run).includes(to)) {
      throw new TransitionError(runId, from, to, [
        `run was parked in ${run.parked_from ?? "an unknown stage"}; it can go back, or one step onward from there`,
      ]);
    }

    const patch: StatePatch = {
      waiting_gate: null,
      parked_from: null,
      ...releaseIfTerminal(to),
      ...(options.resetLoops ? { build_iterations: 0, review_rounds: 0, critic_rounds: 0, resync_rounds: 0 } : {}),
      // A human sending the run (back) to the gate starts a new round, like the builder handing over.
      ...(to === "gate" ? { round: run.round + 1 } : {}),
    };
    return this.commit(run, to, patch, () => {
      const gate = run.waiting_gate ?? "escalation";
      this.store.recordDecision({
        run_id: runId,
        gate,
        mode: run.waiting_gate ? this.config.gates[run.waiting_gate] : "human",
        outcome: to === "rejected" || to === "cancelled" ? "reject" : "approve",
        actor: "human",
        comment: options.comment,
        commit_sha: options.commitSha ?? null,
      });
      this.store.appendEvent(runId, from, to, `human: ${options.comment}`, {
        ...options.data,
        gate,
        resetLoops: !!options.resetLoops,
        // The commit the human approved, so the merge stage can tell whether the approval still holds.
        ...(options.commitSha ? { commit: options.commitSha } : {}),
      });
    });
  }

  /**
   * A human stops a run in any active state. Unlike other moves this ignores the lease: the worker
   * holding it may be the very thing being stopped, and its next move will fail on the changed state.
   */
  cancel(runId: string, comment: string): Run {
    const run = this.load(runId);
    if (isTerminal(run.state)) throw new TransitionError(runId, run.state, "cancelled", [`run is already ${run.state}`]);
    if (!comment.trim()) throw new TransitionError(runId, run.state, "cancelled", ["a comment explaining the decision is required"]);
    return this.commit(run, "cancelled", { waiting_gate: null, ...releaseIfTerminal("cancelled") }, () => {
      this.store.recordDecision({
        run_id: runId,
        gate: run.waiting_gate ?? "escalation",
        mode: "human",
        outcome: "reject",
        actor: "human",
        comment,
      });
      this.store.appendEvent(runId, run.state, "cancelled", `human: ${comment}`);
    });
  }

  /**
   * The run's PR was merged or closed on GitHub, by a human or by the merge stage: finish the run.
   * Merged ends in done, closed without merging in cancelled. Allowed from any active or parked
   * state, but only on the run's own PR and only once GitHub says it is no longer open. A run another
   * worker is driving is refused, so this never races that worker's own moves.
   */
  closeByPullRequest(runId: string, pr: Pick<PullRequestState, "number" | "state" | "mergeCommit"> & { head?: string }, owner?: string): Run {
    const run = this.load(runId);
    const merged = pr.state === "merged";
    const to: RunState = merged ? "done" : "cancelled";
    this.checkLease(run, to, owner);
    const problems: string[] = [];
    if (isTerminal(run.state)) problems.push(`run is already ${run.state}`);
    if (run.pr_number === null) problems.push("run has no pull request");
    else if (pr.number !== run.pr_number) problems.push(`PR #${pr.number} is not the run's PR (#${run.pr_number})`);
    if (pr.state === "open") problems.push(`PR #${pr.number} is still open`);
    if (merged && !pr.mergeCommit) problems.push(`PR #${pr.number} is merged but has no merge commit`);
    if (problems.length) throw new TransitionError(runId, run.state, to, problems);

    const reason = merged ? `merged PR #${pr.number} on GitHub` : `PR #${pr.number} was closed on GitHub without merging`;
    return this.commit(run, to, { waiting_gate: null, parked_from: null, ...releaseIfTerminal(to) }, () => {
      this.store.recordDecision({
        run_id: runId,
        gate: "merge",
        mode: this.config.gates.merge,
        outcome: merged ? "approve" : "reject",
        actor: "human",
        comment: reason,
        commit_sha: merged ? pr.mergeCommit! : null,
      });
      // `commit`: the PR head GitHub merged, as for a merge by the factory; cleanup checks the branch against it.
      this.store.appendEvent(runId, run.state, to, reason, { pr: pr.number, ...(merged ? { mergeCommit: pr.mergeCommit, ...(pr.head ? { commit: pr.head } : {}) } : {}) });
    });
  }

  /**
   * The run's issue was closed on GitHub (done by hand in another PR, a duplicate, not planned):
   * cancel the run. Only for a run without a PR: one with a PR finishes by that PR, and while it is
   * open a human decides (`cancelRun` closes it too). A run another worker is driving is refused,
   * as in closeByPullRequest.
   */
  closeByIssue(runId: string, issue: Pick<IssueState, "number" | "state" | "reason" | "closedBy">, owner?: string): Run {
    const run = this.load(runId);
    this.checkLease(run, "cancelled", owner);
    const problems: string[] = [];
    if (isTerminal(run.state)) problems.push(`run is already ${run.state}`);
    if (run.issue_number !== issue.number) problems.push(`issue #${issue.number} is not the run's issue`);
    if (issue.state !== "closed") problems.push(`issue #${issue.number} is still open`);
    if (run.pr_number !== null) problems.push(`run has PR #${run.pr_number}: it finishes by that PR, or a human decides`);
    if (problems.length) throw new TransitionError(runId, run.state, "cancelled", problems);

    const reason = closedIssueReason(issue);
    return this.commit(run, "cancelled", { waiting_gate: null, parked_from: null, ...releaseIfTerminal("cancelled") }, () => {
      this.store.recordDecision({
        run_id: runId,
        gate: run.waiting_gate ?? "escalation",
        mode: "human",
        outcome: "reject",
        actor: "human",
        comment: reason,
      });
      this.store.appendEvent(runId, run.state, "cancelled", reason, { issue: issue.number, ...(issue.closedBy.length ? { closedBy: issue.closedBy } : {}) });
    });
  }

  private load(runId: string): Run {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`run ${runId} not found`);
    return run;
  }

  private checkLease(run: Run, to: RunState, owner: string | undefined): void {
    const held = run.lease_owner !== null && run.lease_expires_at !== null && run.lease_expires_at > new Date().toISOString();
    if (held && run.lease_owner !== owner) {
      throw new TransitionError(run.id, run.state, to, [`run is leased by ${run.lease_owner}`]);
    }
    if (owner !== undefined && !held) {
      throw new TransitionError(run.id, run.state, to, [`${owner} does not hold a valid lease on this run`]);
    }
  }

  private commit(run: Run, to: RunState, patch: StatePatch, record: () => void): Run {
    return this.store.transaction(() => {
      if (!this.store.writeState(run.id, to, patch, run.state)) {
        const current = this.store.getRun(run.id)?.state ?? "missing";
        throw new TransitionError(run.id, run.state, to, [`run changed concurrently (now ${current})`]);
      }
      record();
      return this.store.getRun(run.id)!;
    });
  }
}

function releaseIfTerminal(to: RunState): StatePatch {
  return isTerminal(to) ? { lease_owner: null, lease_expires_at: null } : {};
}

/** A guard that cannot read its evidence (missing or malformed file) blocks the move rather than crashing. */
function runGuard(guard: Guard, ctx: GuardContext): string[] {
  try {
    return guard(ctx);
  } catch (err) {
    return [`evidence unavailable: ${(err as Error).message}`];
  }
}

/** Why a run ended with its issue, e.g. "issue #173 was closed on GitHub (completed, by #221)". */
export function closedIssueReason(issue: Pick<IssueState, "number" | "reason" | "closedBy">): string {
  const why = [issue.reason?.replace(/_/g, " "), issue.closedBy.length ? `by ${issue.closedBy.map((n) => `#${n}`).join(", ")}` : undefined].filter(Boolean);
  return `issue #${issue.number} was closed on GitHub${why.length ? ` (${why.join(", ")})` : ""}`;
}
