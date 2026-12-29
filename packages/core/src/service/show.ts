import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { isBlocking, isTerminal, parseVerdict, VerdictParseError, type Finding, type VerdictKind } from "@factory/shared";
import { acceptanceCount, readAcceptanceRecord, type CriterionResult } from "../pipeline/acceptance.js";
import { CLEANUP_MARKER } from "../pipeline/cleanup.js";
import { refutedFindings, runDirOf } from "../pipeline/driver.js";
import { settledOf, settledText } from "../pipeline/settled.js";
import { section } from "../pipeline/shared.js";
import type { AgentRun, Project, Run, Store } from "../store/store.js";
import { ServiceError } from "./errors.js";
import { findRun } from "./runs.js";
import { parkingEvent, waitingOn, type FailureItem, type Waiting } from "./waiting.js";

/** Verdict files the overview summarises, with the header that says the most about each. */
const VERDICTS: { kind: VerdictKind; key: string; path: (files: string[]) => string | undefined }[] = [
  { kind: "triage", key: "DECISION", path: () => "triage.md" },
  { kind: "refine", key: "STATUS", path: (files) => latestRoundFile(files, "spec", "refine.md") },
  { kind: "critic", key: "VERDICT", path: (files) => latestRoundFile(files, "spec", "critic.md") },
  { kind: "build", key: "STATUS", path: () => "build.md" },
  { kind: "checks", key: "GATE", path: (files) => latestChecks(files) },
];

/** Every file under dir, as sorted `/`-separated paths relative to it. */
export function listRunFiles(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listRunFiles(join(dir, entry.name), path));
    else out.push(path);
  }
  return out.sort();
}

/** `<folder>-N/<name>` of the highest N (numerically) that has one, e.g. `spec-2/critic.md`. */
export function latestRoundFile(files: string[], folder: "round" | "spec", name: string): string | undefined {
  let best: { round: number; path: string } | undefined;
  for (const path of files) {
    const [dir, file] = path.split("/");
    const match = new RegExp(`^${folder}-(\\d+)$`).exec(dir!);
    if (!match || file !== name || path.split("/").length !== 2) continue;
    const round = Number(match[1]);
    if (!best || round > best.round) best = { round, path };
  }
  return best?.path;
}

/** `round-N/checks.md` of the highest round N (numerically) that has one. */
export function latestChecks(files: string[]): string | undefined {
  return latestRoundFile(files, "round", "checks.md");
}

/** The file list as error messages show it: indented, unstyled. */
function plainFileList(files: string[]): string {
  return files.length ? files.map((f) => `  ${f}`).join("\n") : "  (none)";
}

/** The error for a path that would leave the run folder. */
function outsideRunDir(file: string): ServiceError {
  return new ServiceError(`"${file}" is outside the run folder; give a path inside it, e.g. triage.md or round-1/checks.md.`);
}

/**
 * The run-folder-relative path `file` names, or a ServiceError. Lexical only: `\` counts as a
 * separator on every OS, and anything that would leave the run folder (`..`, absolute or drive
 * paths) is refused. Short names such as `triage` or `checks` name the latest such file.
 */
export function resolveInRunDir(runDir: string, file: string, files: string[]): string {
  const short: Record<string, string | undefined> = {
    triage: "triage.md",
    refine: latestRoundFile(files, "spec", "refine.md"),
    critic: latestRoundFile(files, "spec", "critic.md"),
    build: "build.md",
    checks: latestChecks(files),
    capture: latestRoundFile(files, "round", "capture-report.md"),
    settle: latestRoundFile(files, "round", "settle.md"),
    approval: "approval.md",
    learn: "learn.md",
  };
  if (Object.hasOwn(short, file)) {
    const path = short[file];
    if (!path) {
      const missing =
        file === "checks" ? "No round has a checks.md yet" : file === "capture" || file === "settle" ? `No round has a ${file === "capture" ? "capture-report" : "settle"}.md yet` : `No spec round has a ${file}.md yet`;
      throw new ServiceError(`${missing}. Files in the run folder:\n${plainFileList(files)}`);
    }
    return path;
  }
  const slashed = file.replace(/\\/g, "/");
  const normalised = posix.normalize(slashed);
  const outside =
    posix.isAbsolute(slashed) ||
    win32.isAbsolute(file) ||
    /^[a-zA-Z]:/.test(slashed) ||
    normalised === ".." ||
    normalised.startsWith("../");
  const rel = relative(runDir, resolve(runDir, normalised));
  if (outside || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw outsideRunDir(file);
  return normalised;
}

/** One section of the overview, about one file of the run folder. */
export type OverviewSection =
  /** A verdict file: the header value that says the most, its summary and, for reviews, what blocks. */
  | { kind: "verdict"; path: string; key: string; value: string; summary: string[]; blocking: Finding[]; refuted: number }
  /** A verdict file that does not parse: the first problem. */
  | { kind: "unparsed"; path: string; problem: string }
  /** The capture report: the items of its summary. */
  | { kind: "capture"; path: string; summary: string[] }
  /** The acceptance lens's result: each criterion with its status and evidence, and the count line. */
  | { kind: "acceptance"; path: string; count: string; criteria: CriterionResult[] };

export interface RunOverview {
  run: Run;
  /** The synced issue's title, when the run has an issue and it is synced. */
  issueTitle?: string;
  runDir: string;
  /** Whether the run folder exists yet; without it there are no files or sections. */
  hasRunDir: boolean;
  /** Every file in the run folder, sorted, `/`-separated. */
  files: string[];
  /** In the order to show them. */
  sections: OverviewSection[];
  /**
   * The unresolved review threads and failed optional checks the merge gate waits on, so they are
   * seen before anyone approves. Their text comes from GitHub: show it as text only.
   */
  openFeedback?: FailureItem[];
  /** Its issue was closed on GitHub while its PR is open; cancelling closes the PR too (see waitingOn). */
  issueClosed?: { pr: number };
  /** It stopped at its budget (see waitingOn); the parking reason breaks the spend down. */
  budgetReached?: NonNullable<Waiting["budgetReached"]> & { reason: string };
  /** In the merge stage, it waits for another run of the project to merge first. */
  mergeSlot?: Waiting["mergeSlot"];
  /** A finished run whose worktree and branch were not cleaned up yet (see leftoverOf). */
  leftover?: Leftover;
  /** What a run waiting for its author (`needs_info`) asked them. Agent text derived from the issue: show it as text only. */
  questions?: string[];
  /** What the settler decided when a loop stopped, oldest first: "settled by the agent: another round · ...". Agent text. */
  settled?: string[];
  /** Its agents in the order they ran, with what each cost. Usage is null for agents from before it was recorded. */
  agents: AgentUsage[];
}

export interface AgentUsage {
  role: string;
  model: string | null;
  effort: string | null;
  status: AgentRun["status"];
  turns: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  contextPeakTokens: number | null;
  costUsd: number | null;
}

/**
 * The items of a markdown list, bulleted or numbered. A line that starts no item continues the one
 * before, as an agent wraps a long question.
 */
export function listItems(text: string): string[] {
  const items: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // \S after \s+: the two can't share characters, so a run of spaces never backtracks.
    const item = /^(?:[-*]|\d+[.)])\s+(\S.*)$/.exec(line)?.[1];
    if (item !== undefined) items.push(item);
    else if (items.length) items[items.length - 1] += ` ${line}`;
  }
  return items;
}

/**
 * The questions of the stage that parked the run in `needs_info`: triage's, or the spec critic's
 * latest round. Undefined while the run waits for anything else, or the file has none.
 */
function questionsOf(store: Store, run: Run, runDir: string, files: string[]): string[] | undefined {
  if (run.state !== "needs_info") return undefined;
  const asked = store.listEvents(run.id).findLast((e) => e.to_state === "needs_info");
  const path = asked?.from_state === "critic" ? latestRoundFile(files, "spec", "critic.md") : "triage.md";
  if (!path || !files.includes(path)) return undefined;
  const items = listItems(section(readFileSync(join(runDir, path), "utf8"), "questions") ?? "");
  return items.length ? items : undefined;
}

/** What a finished run still has, and, when cleanup kept it on purpose, why. */
export interface Leftover {
  worktree: string;
  branch: string;
  kept?: string;
}

/**
 * A finished run's worktree and branch, unless cleanup dealt with them. Read from the run's cleanup
 * marker, without asking git, so a page can show it cheaply. A cleanup that removed them but kept
 * the remote branch (pushed to after the merge) leaves nothing here to clean up.
 */
export function leftoverOf(run: Run, runDir: string): Leftover | undefined {
  if (!isTerminal(run.state) || !run.worktree_path || !run.branch) return undefined;
  let marker: { kept?: unknown; removed?: unknown } | undefined;
  try {
    marker = JSON.parse(readFileSync(join(runDir, CLEANUP_MARKER), "utf8")) as { kept?: unknown; removed?: unknown };
  } catch {
    marker = undefined;
  }
  if (marker && (typeof marker.kept !== "string" || (Array.isArray(marker.removed) && marker.removed.length > 0))) return undefined;
  return { worktree: run.worktree_path, branch: run.branch, ...(marker ? { kept: marker.kept as string } : {}) };
}

function sectionsOf(runDir: string, files: string[]): OverviewSection[] {
  const sections: OverviewSection[] = [];
  const unparsed = (path: string, err: VerdictParseError): OverviewSection => ({ kind: "unparsed", path, problem: err.problems[0] ?? err.message });

  /** A verdict file's header value and summary, when the file exists. */
  const summarise = (path: string | undefined, kind: VerdictKind, key: string) => {
    if (!path || !files.includes(path)) return;
    try {
      const verdict = parseVerdict(kind, readFileSync(join(runDir, path), "utf8"));
      sections.push({ kind: "verdict", path, key, value: String((verdict.header as Record<string, unknown>)[key]), summary: verdict.summary, blocking: [], refuted: 0 });
    } catch (err) {
      if (!(err instanceof VerdictParseError)) throw err;
      sections.push(unparsed(path, err));
    }
  };
  const checks = latestChecks(files);
  for (const { kind, key, path } of VERDICTS) summarise(path(files), kind, key);

  // The reviews of the latest gated round, each lens with its verdict and the findings that block,
  // then the verifier's judgement of those: the findings it confirmed and how many it refuted.
  const round = checks?.split("/")[0];
  // The acceptance lens is shown per criterion from the engine's record rather than as a review.
  const acceptance = round ? readAcceptanceRecord(join(runDir, round)) : undefined;
  if (acceptance) {
    sections.push({ kind: "acceptance", path: `${round}/acceptance.json`, count: acceptanceCount(acceptance.criteria), criteria: acceptance.criteria });
  }
  const judged = files.filter(
    (f) => round && ((f.startsWith(`${round}/review-`) && f.endsWith(".md") && !(acceptance && f === `${round}/review-acceptance.md`)) || f === `${round}/verify.md`),
  );
  for (const path of judged) {
    try {
      const kind = path.endsWith("/verify.md") ? "verify" : "review";
      const verdict = parseVerdict(kind, readFileSync(join(runDir, path), "utf8"));
      sections.push({
        kind: "verdict",
        path,
        key: "VERDICT",
        value: verdict.header.VERDICT,
        summary: verdict.summary,
        blocking: verdict.findings.filter(isBlocking),
        refuted: kind === "verify" ? refutedFindings(verdict.body).length : 0,
      });
    } catch (err) {
      if (!(err instanceof VerdictParseError)) throw err;
      sections.push(unparsed(path, err));
    }
  }

  // The capture stage's report: its summary says what was shot, new browser errors and the upload.
  const capture = latestRoundFile(files, "round", "capture-report.md");
  if (capture) {
    const text = readFileSync(join(runDir, capture), "utf8");
    const summary = /^## Summary\s*$([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/m.exec(text)?.[1] ?? "";
    sections.push({ kind: "capture", path: capture, summary: summary.split(/\r?\n/).flatMap((l) => /^[-*]\s+(.+)$/.exec(l.trim())?.[1] ?? []) });
  }

  summarise(latestRoundFile(files, "round", "settle.md"), "settle", "DECISION");
  // The merge stage: the quality gate again after merging the default branch in, and the approver's call.
  summarise(round && `${round}/resync/checks.md`, "checks", "GATE");
  summarise("approval.md", "approver", "DECISION");
  // After the merge: what the learner made of the run (its lessons wait in `factory lessons`).
  summarise("learn.md", "learn", "LESSONS");
  return sections;
}

/** A run's overview: its row, issue title, the latest verdicts of its run folder and its files. Read-only. */
export function runOverview(store: Store, project: Project, ref: string): RunOverview {
  const run = findRun(store, project, ref);
  const runDir = runDirOf(project.repo_path, run.id);
  const files = listRunFiles(runDir);
  const issueTitle = run.issue_number ? store.getIssue(project.id, run.issue_number)?.title : undefined;
  const hasRunDir = existsSync(runDir);
  const { failure, issueClosed, budgetReached, mergeSlot } = waitingOn(store, project, run);
  const budget = budgetReached && { ...budgetReached, reason: parkingEvent(store.listEvents(run.id))?.reason ?? "" };
  const leftover = leftoverOf(run, runDir);
  const questions = questionsOf(store, run, runDir, files);
  const settled = store.listEvents(run.id).flatMap((e) => settledOf(e) ?? []).map(settledText);
  return {
    run,
    issueTitle,
    runDir,
    hasRunDir,
    files,
    sections: hasRunDir ? sectionsOf(runDir, files) : [],
    ...(failure?.kind === "feedback" ? { openFeedback: failure.items } : {}),
    ...(issueClosed ? { issueClosed } : {}),
    ...(budget ? { budgetReached: budget } : {}),
    ...(mergeSlot ? { mergeSlot } : {}),
    ...(leftover ? { leftover } : {}),
    ...(questions ? { questions } : {}),
    ...(settled.length ? { settled } : {}),
    agents: store.listAgentRuns(run.id).map((a) => ({
      role: a.role,
      model: a.model,
      effort: a.effort,
      status: a.status,
      turns: a.turns,
      cacheReadTokens: a.cache_read_tokens,
      cacheWriteTokens: a.cache_write_tokens,
      outputTokens: a.output_tokens,
      contextPeakTokens: a.context_peak_tokens,
      costUsd: a.cost_usd,
    })),
  };
}

/** One lens's review of the latest gated round: its verdict and how many findings it has and how many block. */
export type ReviewSummary =
  | { lens: string; path: string; verdict: string; findings: number; blocking: number }
  /** A review file that does not parse: the first problem, never a verdict. */
  | { lens: string; path: string; problem: string };

/**
 * The reviews of the same round the overview shows (the latest with a checks.md), one per lens,
 * for a merge decision. Read-only; empty when there is no run folder or no reviewed round.
 */
export function latestReviews(store: Store, project: Project, ref: string): ReviewSummary[] {
  const run = findRun(store, project, ref);
  const runDir = runDirOf(project.repo_path, run.id);
  const files = listRunFiles(runDir);
  const round = latestChecks(files)?.split("/")[0];
  if (!round) return [];
  return files.flatMap((path): ReviewSummary[] => {
    const prefix = `${round}/review-`;
    if (!path.startsWith(prefix) || !path.endsWith(".md")) return [];
    const lens = path.slice(prefix.length, -".md".length);
    if (!lens || lens.includes("/")) return [];
    try {
      const verdict = parseVerdict("review", readFileSync(join(runDir, path), "utf8"));
      return [{ lens, path, verdict: verdict.header.VERDICT, findings: verdict.findings.length, blocking: verdict.findings.filter(isBlocking).length }];
    } catch (err) {
      if (!(err instanceof VerdictParseError)) throw err;
      return [{ lens, path, problem: err.problems[0] ?? err.message }];
    }
  });
}

/** How much of a file `unshownFile` looks at: enough for any image or video header. */
const SNIFF_BYTES = 8192;

/**
 * Whether bytes have no text to show: a NUL byte (images, videos, UTF-16), or so many bytes that
 * are not UTF-8 that the text would be mostly replacement characters. A log that is plain text but
 * for a few stray bytes, such as an app's localised message in another code page, is still text:
 * it is the log to read when capture fails.
 */
export function isBinary(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return true;
  const text = new TextDecoder("utf-8").decode(bytes);
  let broken = 0;
  for (const ch of text) if (ch === "\uFFFD") broken++;
  return broken * 10 > [...text].length;
}

/** Why a file of the run folder can't be shown in the page, judged from its size and first kilobytes. */
export type Unshown = "binary" | "too_big";

/**
 * Whether a file can't be shown, and why, for a listing: its size, then its first few kilobytes.
 * Undefined for a file that can't be read now (removed meanwhile, locked): opening it says why.
 */
export function unshownFile(path: string, maxBytes: number): Unshown | undefined {
  try {
    const fd = openSync(path, "r");
    try {
      if (fstatSync(fd).size > maxBytes) return "too_big";
      const head = Buffer.alloc(SNIFF_BYTES);
      return isBinary(head.subarray(0, readSync(fd, head, 0, SNIFF_BYTES, 0))) ? "binary" : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** A size limit in words: whole megabytes or kilobytes. */
const sizeLimit = (bytes: number) => (bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${Math.round(bytes / 1024)} KB`);

/**
 * One file of a run folder, by path or short name (see resolveInRunDir), exactly as it is on disk.
 * `maxBytes` refuses a bigger file rather than read it; `binary` says it has no text to show.
 */
export function runFile(
  store: Store,
  project: Project,
  ref: string,
  file: string,
  options: { maxBytes?: number } = {},
): { run: Run; path: string; text: string; binary: boolean } {
  const run = findRun(store, project, ref);
  const runDir = runDirOf(project.repo_path, run.id);
  const files = listRunFiles(runDir);
  const path = resolveInRunDir(runDir, file, files);
  // Checked again on the very path that is read, so a gap in the lexical checks above cannot reach
  // a file outside the run folder (the web app sends `file` as it gets it).
  const root = resolve(runDir);
  const full = resolve(root, path);
  if (!full.startsWith(root + sep)) throw outsideRunDir(file);
  if (!existsSync(full) || !statSync(full).isFile()) {
    throw new ServiceError(`No file "${path}" in the run folder of ${run.id}. Files there:\n${plainFileList(files)}`);
  }
  const size = statSync(full).size;
  if (options.maxBytes !== undefined && size > options.maxBytes) {
    throw new ServiceError(`"${path}" is too big to show here (over ${sizeLimit(options.maxBytes)}). Open it from the run folder.`);
  }
  const bytes = readFileSync(full);
  return { run, path, text: bytes.toString("utf8"), binary: isBinary(bytes) };
}
