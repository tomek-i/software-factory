import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import type { FactoryConfig } from "@factory/shared";
import type { FactoryEvents } from "../events.js";
import { runCommand, type CommandRunner } from "../util/exec.js";
import { killTree } from "../util/process.js";
import { withoutVars } from "../agents/runner.js";
import { NOTIFY_ENV_VARS } from "../notify/notify.js";
import { scanDiffForSecrets, type SecretHit } from "./secrets.js";
import { machineSettingsProblem } from "../machine.js";
import { GateCancelledError, takeCheckSlot, waitMarker, type CheckSlotOptions } from "./slots.js";

export { GateCancelledError } from "./slots.js";

export type Check = FactoryConfig["checks"][number];

export interface CheckResult {
  name: string;
  command: string;
  passed: boolean;
  timedOut: boolean;
  exitCode: number | undefined;
  durationMs: number;
  /** Last lines of output, for the builder to act on. */
  tail: string;
  /** How many times the check ran: more than once when a failure was retried. */
  attempts: number;
}

export interface SecretScan {
  tool: "gitleaks" | "regex";
  hits: SecretHit[];
  /** Set when gitleaks was found but could not run, so the regex fallback was used. */
  note?: string;
}

export interface QualityGateResult {
  passed: boolean;
  head: string;
  checks: CheckResult[];
  secrets: SecretScan;
  checksFile: string;
  logFile: string;
}

export interface QualityGateOptions {
  runId: string;
  worktreePath: string;
  defaultBranch: string;
  /** From the trusted config (default branch), never the worktree's copy. */
  checks: Check[];
  /** `.factory/runs/<run>/round-N`; receives checks.md and checks.log. */
  roundDir: string;
  run?: CommandRunner;
  events?: FactoryEvents;
  /** Whether gitleaks is available; detected from PATH by default. */
  gitleaks?: boolean;
  /** Aborting ends the wait for a check slot or kills the running check's process tree, and throws GateCancelledError. */
  signal?: AbortSignal;
  /** The run's folder, where a run waiting for a check slot says so (`checkSlotWaitOf`). */
  runDir?: string;
  /** Where the check slots are and how they behave; the machine's by default. Tests shorten the times. */
  slots?: Pick<CheckSlotOptions, "dir" | "count" | "leaseMs" | "pollMs">;
}

const TAIL_LINES = 60;

const tailOf = (text: string) => text.trimEnd().split(/\r?\n/).slice(-TAIL_LINES).join("\n");

/**
 * Credentials the checks never need. Checks run code the builder wrote from issue text, so they
 * must not be able to read the tokens of the person running the factory.
 */
export const CHECK_ENV_DENYLIST = ["ANTHROPIC_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", ...NOTIFY_ENV_VARS];

async function runCheck(check: Check, cwd: string, logFile: string, attempt: number, signal?: AbortSignal): Promise<CheckResult> {
  if (signal?.aborted) throw new GateCancelledError("quality gate was cancelled");
  const started = Date.now();
  appendFileSync(logFile, `\n===== ${check.name}${attempt > 1 ? ` (attempt ${attempt})` : ""}: ${check.run}\n`);
  const child = execa(check.run, {
    shell: true,
    cwd,
    all: true,
    reject: false,
    windowsHide: true,
    stdin: "ignore",
    extendEnv: false,
    // Test runners stay out of watch mode and interactive prompts under CI.
    env: { ...withoutVars(process.env, CHECK_ENV_DENYLIST), CI: "1" },
  });
  let timedOut = false;
  let cancelled = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid !== undefined) killTree(child.pid);
  }, check.timeout_sec * 1000);
  const onAbort = () => {
    cancelled = true;
    if (child.pid !== undefined) killTree(child.pid);
  };
  signal?.addEventListener("abort", onAbort);
  const result = await child;
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  if (cancelled) throw new GateCancelledError("quality gate was cancelled");

  const output = typeof result.all === "string" ? result.all : "";
  appendFileSync(logFile, output + `\n===== ${check.name}: ${timedOut ? "TIMED OUT" : `exit ${result.exitCode}`}\n`);
  const tail = timedOut ? `${tailOf(output)}\n\ntimed out after ${check.timeout_sec}s`.trim() : tailOf(output);
  return {
    name: check.name,
    command: check.run,
    passed: !timedOut && result.exitCode === 0,
    timedOut,
    exitCode: result.exitCode,
    durationMs: Date.now() - started,
    tail,
    attempts: attempt,
  };
}

/** Run a check, and run it again after a failure up to `retries` times: only a repeated failure counts. */
async function runWithRetries(check: Check, cwd: string, logFile: string, signal?: AbortSignal): Promise<CheckResult> {
  let result = await runCheck(check, cwd, logFile, 1, signal);
  while (!result.passed && result.attempts <= check.retries) {
    result = await runCheck(check, cwd, logFile, result.attempts + 1, signal);
  }
  return result;
}

/**
 * The checks of different runs take turns across the machine (see `gate/slots.ts`): two test suites
 * at once slow each other down until their tests time out.
 */
async function takeTurn<T>(options: QualityGateOptions, fn: () => Promise<T>): Promise<T> {
  // Nothing to run, nothing to wait for.
  if (options.checks.length === 0) return fn();
  const marker = options.runDir === undefined ? undefined : waitMarker(options.runDir);
  let slot;
  try {
    slot = await takeCheckSlot({
      ...options.slots,
      signal: options.signal,
      runId: options.runId,
      onWait: () => {
        marker?.start();
        options.events?.emit({ type: "gate:wait", runId: options.runId });
        // Someone who raised the limit and still sees runs wait needs to know the setting was not used.
        const problem = machineSettingsProblem();
        if (problem) options.events?.emit({ type: "info", runId: options.runId, message: problem });
      },
      onPoll: () => marker?.touch(),
    });
  } finally {
    marker?.clear();
  }
  if (slot.waited) options.events?.emit({ type: "gate:slot", runId: options.runId });
  try {
    return await fn();
  } finally {
    slot.release();
  }
}

function hasGitleaks(run: CommandRunner, cwd: string): boolean {
  return run("gitleaks", ["version"], { cwd }).code === 0;
}

/**
 * Scan every commit the branch adds over the default branch, not just the net diff: a key added
 * in one commit and deleted in the next is still published by a push.
 */
export function scanSecrets(
  options: { worktreePath: string; defaultBranch: string; reportDir: string; gitleaks?: boolean },
  run: CommandRunner = runCommand,
): SecretScan {
  const cwd = options.worktreePath;
  const range = `origin/${options.defaultBranch}..HEAD`;
  let note: string | undefined;
  if (options.gitleaks ?? hasGitleaks(run, cwd)) {
    mkdirSync(options.reportDir, { recursive: true });
    const report = join(options.reportDir, "gitleaks.json");
    const result = run(
      "gitleaks",
      ["detect", "--source", cwd, "--log-opts", range, "--no-banner", "--redact", "--report-format", "json", "--report-path", report, "--exit-code", "1"],
      { cwd },
    );
    if (result.code === 0) return { tool: "gitleaks", hits: [] };
    if (result.code === 1) {
      const found = JSON.parse(readFileSync(report, "utf8")) as { File: string; StartLine: number; RuleID: string }[];
      return { tool: "gitleaks", hits: found.map((f) => ({ file: f.File, line: f.StartLine, rule: f.RuleID })) };
    }
    note = `gitleaks failed (exit ${result.code}), used the built-in patterns instead`;
  }
  const patches = run("git", ["log", "-p", "--unified=0", "--no-color", "--format=", range], { cwd });
  if (patches.code !== 0) throw new Error(`git log failed: ${patches.stderr}`);
  const hits = scanDiffForSecrets(patches.stdout);
  // The same line can be reported by several commits; list it once.
  const unique = [...new Map(hits.map((h) => [`${h.file}:${h.line}:${h.rule}`, h])).values()];
  return { tool: "regex", hits: unique, note };
}

/** checks.md: the verdict file the state machine reads (GATE + COMMIT), plus what the builder needs to fix. */
export function renderChecks(result: Omit<QualityGateResult, "checksFile" | "logFile">): string {
  const lines = [`GATE: ${result.passed ? "PASS" : "FAIL"}`, `COMMIT: ${result.head}`, "", "## Summary"];
  if (result.checks.length === 0) lines.push("- no checks are configured in .factory/config.yaml");
  for (const c of result.checks) {
    const status = c.passed ? "passed" : c.timedOut ? "TIMED OUT" : `FAILED (exit ${c.exitCode})`;
    const attempts = c.attempts > 1 ? (c.passed ? ` on attempt ${c.attempts} (it failed before: flaky)` : ` on all ${c.attempts} attempts`) : "";
    lines.push(`- ${c.name}: ${status}${attempts} in ${(c.durationMs / 1000).toFixed(1)}s`);
  }
  const { secrets } = result;
  lines.push(
    secrets.hits.length
      ? `- secret scan (${secrets.tool}): ${secrets.hits.length} possible secret(s) added`
      : `- secret scan (${secrets.tool}): nothing found`,
  );
  if (secrets.note) lines.push(`- note: ${secrets.note}`);

  const failed = result.checks.filter((c) => !c.passed);
  if (failed.length || secrets.hits.length) lines.push("", "## Failures");
  for (const c of failed) {
    lines.push("", `### ${c.name}: \`${c.command}\``, "", "```text", c.tail || "(no output)", "```");
  }
  if (secrets.hits.length) {
    lines.push("", "### secrets", "Remove these from the branch's history and use configuration or environment variables instead:");
    for (const hit of secrets.hits) lines.push(`- ${hit.file}:${hit.line} (${hit.rule})`);
  }
  return lines.join("\n") + "\n";
}

/** Run the configured checks and a secret scan against the worktree's HEAD and write round-N/checks.md. */
export async function runQualityGate(options: QualityGateOptions): Promise<QualityGateResult> {
  const run = options.run ?? runCommand;
  mkdirSync(options.roundDir, { recursive: true });
  const logFile = join(options.roundDir, "checks.log");
  writeFileSync(logFile, "");

  const headResult = run("git", ["rev-parse", "HEAD"], { cwd: options.worktreePath });
  if (headResult.code !== 0) throw new Error(`git rev-parse HEAD failed: ${headResult.stderr}`);
  const head = headResult.stdout;

  const checks = await takeTurn(options, async () => {
    const results: CheckResult[] = [];
    for (const check of options.checks) {
      const result = await runWithRetries(check, options.worktreePath, logFile, options.signal);
      results.push(result);
      options.events?.emit({ type: "gate:check", runId: options.runId, name: check.name, passed: result.passed, durationMs: result.durationMs });
    }
    return results;
  });
  const secrets = scanSecrets({ ...options, reportDir: options.roundDir }, run);

  // The checks must have run on the commit we report: if HEAD moved meanwhile (an agent still
  // running, a manual commit), the result proves nothing about the new commit.
  const after = run("git", ["rev-parse", "HEAD"], { cwd: options.worktreePath }).stdout;
  if (after !== head) throw new Error(`HEAD moved from ${head.slice(0, 7)} to ${after.slice(0, 7)} while the gate ran`);

  const passed = checks.every((c) => c.passed) && secrets.hits.length === 0;
  const checksFile = join(options.roundDir, "checks.md");
  writeFileSync(checksFile, renderChecks({ passed, head, checks, secrets }));
  return { passed, head, checks, secrets, checksFile, logFile };
}
