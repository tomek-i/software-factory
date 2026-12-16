import type { FactoryConfig } from "@factory/shared";
import { loadTrustedConfig, trustedReader } from "../config/trusted.js";
import { applyStatusLabels } from "../github/labels.js";
import { ghPort, type GithubPort } from "../github/port.js";
import { cleanupFinishedRun, cleanupFinishedRuns, describeCleanup } from "../pipeline/cleanup.js";
import { runDirOf } from "../pipeline/driver.js";
import { reconcileWithGithub } from "../pipeline/reconcile.js";
import type { Project, Run, Store } from "../store/store.js";
import type { CommandRunner } from "../util/exec.js";

/**
 * Finish runs whose PR was merged or closed, or whose issue was closed, on GitHub since the factory
 * last looked (see reconcileWithGithub). Returns one line per run that moved, or a warning. Never throws, so a GitHub outage or a missing login never
 * stops the action that asked.
 */
export function reconcileRuns(
  store: Store,
  project: Project,
  config: FactoryConfig,
  deps: { github?: GithubPort; run?: CommandRunner },
  onMoved?: (runId: string) => void,
): string[] {
  // Without a GitHub repository no run has a PR or an issue on GitHub.
  if (!deps.github && !project.github_repo) return [];
  const labelWarnings: string[] = [];
  try {
    const github = deps.github ?? ghPort(project, deps.run);
    const labels = statusLabeller(project, config, github, deps.run);
    const lines = reconcileWithGithub(store, project, github, config, (runId) => {
      const run = store.getRun(runId);
      const warning = run && labels(run);
      if (warning) labelWarnings.push(`warning: ${warning}`);
      onMoved?.(runId);
    });
    return [...lines, ...labelWarnings];
  } catch (err) {
    return [...labelWarnings, `warning: could not check GitHub: ${(err as Error).message}`];
  }
}

/**
 * Sets a finished run's status labels by the trusted config, read the first time a run moved: most
 * reconciles move none. When it cannot be read, whether labels are on is unknown, so none are set;
 * the working copy's setting only decides whether that is worth a warning.
 */
function statusLabeller(project: Project, config: FactoryConfig, github: GithubPort, run?: CommandRunner): (moved: Run) => string | undefined {
  let trusted: FactoryConfig | Error | undefined;
  return (moved) => {
    if (trusted === undefined) {
      try {
        const defaultBranch = config.project.default_branch;
        trusted = loadTrustedConfig(trustedReader(project.repo_path, defaultBranch, run), defaultBranch);
      } catch (err) {
        trusted = err as Error;
      }
    }
    if (trusted instanceof Error) return config.github.status_labels ? `status labels not set: ${trusted.message.split("\n")[0]}` : undefined;
    return applyStatusLabels(() => github, trusted, moved);
  };
}

/** What reconcileAndSweep did, as lines in the order it happened. */
export interface ReconcileReport {
  /** Runs finished because their PR was merged or closed, or their issue was closed. */
  moved: string[];
  /** From reconcileRuns: the runs that moved, and warnings. */
  reconciled: string[];
  /** From cleaning up the runs that moved. */
  cleaned: string[];
  /** From the sweep of other finished runs. */
  swept: string[];
}

/** Every line of a ReconcileReport, in order. */
export function reportLines(report: ReconcileReport): string[] {
  return [...report.reconciled, ...report.cleaned, ...report.swept];
}

/**
 * reconcileRuns, then clean up: the runs it finished right away (no worker holds them, or it would
 * have left them alone), and other finished runs through the sweep.
 */
export function reconcileAndSweep(store: Store, project: Project, config: FactoryConfig, deps: { github?: GithubPort; run?: CommandRunner }): ReconcileReport {
  const moved: string[] = [];
  const reconciled = reconcileRuns(store, project, config, deps, (id) => moved.push(id));
  const cleaned = moved.flatMap((id) => cleanUpNow(store, project, config, id, deps.run));
  return { moved, reconciled, cleaned, swept: sweepFinishedRuns(store, project, config, deps) };
}

/**
 * Remove the worktrees and branches of finished runs that still have them (see cleanupFinishedRuns):
 * runs whose PR was merged by hand, or that finished before cleanup existed. Never throws.
 */
export function sweepFinishedRuns(
  store: Store,
  project: Project,
  config: FactoryConfig,
  deps: { run?: CommandRunner; dryRun?: boolean; recheckKept?: boolean; graceMs?: number; onSkipped?: (runId: string, why: string, recent: boolean) => void },
): string[] {
  try {
    return cleanupFinishedRuns(store, project, {
      defaultBranch: config.project.default_branch,
      runDirOf: (id) => runDirOf(project.repo_path, id),
      run: deps.run,
      dryRun: deps.dryRun,
      recheckKept: deps.recheckKept,
      graceMs: deps.graceMs,
      onSkipped: deps.onSkipped,
    });
  } catch (err) {
    return [`warning: could not clean up finished runs: ${(err as Error).message.split("\n")[0]}`];
  }
}

/** What `factory cleanup` and the web app's cleanup did: removed and kept (`lines`), and the runs it left alone. */
export interface CleanupReport {
  lines: string[];
  /** `recent`: left alone only because it just finished; cleaning up with `now` removes it. */
  skipped: { runId: string; why: string; recent: boolean }[];
}

/**
 * Clean up every finished run that still has its worktree, as the sweep does, and also look again at
 * runs kept because of unpushed work, in case it has been pushed since. `now` skips the wait after a
 * run finished; a run a worker still holds is always left to it.
 */
export function cleanupRuns(store: Store, project: Project, config: FactoryConfig, options: { run?: CommandRunner; dryRun?: boolean; now?: boolean } = {}): CleanupReport {
  const skipped: CleanupReport["skipped"] = [];
  const lines = sweepFinishedRuns(store, project, config, {
    run: options.run,
    dryRun: options.dryRun,
    recheckKept: true,
    graceMs: options.now ? 0 : undefined,
    onSkipped: (runId, why, recent) => skipped.push({ runId, why, recent }),
  });
  return { lines, skipped };
}

/** Clean up one run that just finished and that no worker drives. Returns its lines. */
export function cleanUpNow(store: Store, project: Project, config: FactoryConfig, runId: string, run?: CommandRunner): string[] {
  const target = store.getRun(runId);
  if (!target) return [];
  try {
    const result = cleanupFinishedRun(store, target, { root: project.repo_path, runDir: runDirOf(project.repo_path, runId), defaultBranch: config.project.default_branch, run });
    return describeCleanup(runId, result);
  } catch (err) {
    return [`warning: could not clean up ${runId}: ${(err as Error).message.split("\n")[0]}`];
  }
}
