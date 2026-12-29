import { isPaused, mergeSlotText, runFile, runOverview, type AgentUsage, type RunOverview } from "@factory/core";
import { withProject } from "../context.js";
import { plain, type Style } from "../style.js";
import type { RunDeps } from "./runs.js";

function fileList(files: string[], style: Style): string {
  return files.length ? files.map((f) => `  ${style.detail(f)}`).join("\n") : "  (none)";
}

function overview({ run, issueTitle, runDir, hasRunDir, files, sections, openFeedback, issueClosed, budgetReached, mergeSlot, questions, settled, agents }: RunOverview, style: Style): string {
  const lines = [`Run ${style.detail(run.id)}`, `  state:   ${style.state(run.state)}`];
  if (run.waiting_gate) lines.push(`  waiting: ${style.attention(`${run.waiting_gate} gate`)}`);
  if (mergeSlot) lines.push(`  turn:    ${style.attention(mergeSlotText(mergeSlot))}`);
  if (isPaused(run)) lines.push(`  paused:  ${style.attention(`since ${run.paused_at}`)} ${style.hint(`(\`factory unpause ${run.id}\` continues it)`)}`);
  // Times merging the default branch sent the run back to the builder, apart from review rounds (loops.max_resyncs).
  if (run.resync_rounds) lines.push(`  resyncs: ${run.resync_rounds}`);
  lines.push(
    `  issue:   ${run.issue_number ? `#${run.issue_number} ${issueTitle ?? run.title}` : `- ${run.title}`}`,
    `  branch:  ${run.branch ? style.detail(run.branch) : "-"}`,
    `  PR:      ${run.pr_number ? style.detail(`#${run.pr_number}`) : "-"}`,
  );
  // First: the work may be done elsewhere, which makes every other question moot.
  if (issueClosed) {
    lines.push(
      "",
      style.attention(`Issue #${run.issue_number} was closed on GitHub, so this work may be done elsewhere.`),
      style.hint(`\`factory cancel ${run.id}\` also closes PR #${issueClosed.pr} and deletes its branch.`),
    );
  }
  if (budgetReached) {
    lines.push(
      "",
      style.attention(budgetReached.reason),
      style.hint(
        `Raise it for this run with \`factory approve ${run.id} ${[budgetReached.limit, budgetReached.also?.limit]
          .flatMap((limit) => (limit === "run" ? ["--budget <usd>"] : limit === "round" ? ["--round-budget <usd>"] : []))
          .join(" ")}\`, or resume it as is with \`factory resume\`, which stops it again before its next agent turn.`,
      ),
    );
  }
  // Before anything else: this is what the merge gate asks about.
  if (openFeedback?.length) {
    lines.push("", style.title(`Open on PR #${run.pr_number}`));
    for (const item of openFeedback) {
      const where = item.file ? ` at ${item.file}${item.line ? `:${item.line}` : ""}` : "";
      lines.push(`  - ${item.name}${where}${item.summary ? `: ${item.summary}` : ""}${item.link ? ` ${style.detail(`(${item.link})`)}` : ""}`);
    }
    lines.push(
      style.hint(`Merge anyway with \`factory approve ${run.id}\`, or send it to the builder with \`factory resume ${run.id} --to build -m "fix the open review threads and checks"\`.`),
    );
  }
  // What the run waits for: the author's answers to these.
  if (questions?.length) {
    lines.push("", style.title(`Questions for the author of #${run.issue_number}`), ...questions.map((q, i) => `  ${i + 1}. ${q}`));
    lines.push(style.hint(`Triage reads the issue's description, not its comments. Once the answers are there, \`factory run ${run.issue_number}\` triages it again.`));
  }

  if (settled) lines.push("", style.title("Loop stops an agent looked at"), ...settled.map((s) => `  - ${s}`));

  if (!hasRunDir) {
    lines.push("", `No files yet: ${style.detail(runDir)} does not exist.`);
    return lines.join("\n");
  }

  const summary = (items: string[]) => (items.length ? items.map((s) => `  - ${s}`) : ["  (no summary)"]);
  for (const section of sections) {
    lines.push("");
    switch (section.kind) {
      // `path (KEY: VALUE)`: the path is the section's title, and the value is coloured by meaning.
      case "verdict":
        lines.push(`${style.title(section.path)} (${section.key}: ${style.verdict(section.value)})`, ...summary(section.summary));
        for (const f of section.blocking) {
          lines.push(`  ${f.severity}: ${f.claim}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`);
        }
        if (section.refuted) lines.push(`  refuted: ${section.refuted}`);
        break;
      case "unparsed":
        lines.push(`${style.title(section.path)} (could not be parsed: ${section.problem})`);
        break;
      case "capture":
        lines.push(style.title(section.path), ...summary(section.summary));
        break;
      case "acceptance":
        lines.push(`${style.title(section.path)} (acceptance criteria: ${section.count})`);
        for (const c of section.criteria) {
          lines.push(`  ${c.id} ${style.verdict(c.status)}: ${c.text}`);
          if (c.evidence) lines.push(`    ${c.evidence}`);
        }
    }
  }

  if (agents.length) lines.push("", ...agentTable(agents, style));
  lines.push("", `Files in ${style.detail(runDir)}:`, fileList(files, style), "", `Show one with \`factory show ${run.id} <file>\`, e.g. \`factory show ${run.id} triage\`.`);
  return lines.join("\n");
}

/** Token counts as `850`, `12.3k` or `1.2M`; `-` when not recorded. */
export function tokens(n: number | null | undefined): string {
  if (n == null) return "-";
  if (n < 1000) return String(n);
  // Below 999,950 so a count that rounds to 1000.0k shows as 1.0M.
  if (n < 999_950) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Rows as aligned columns: the first `textColumns` left-aligned, the numbers after them right-aligned. */
export function columns(header: string[], rows: string[][], textColumns: number): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => (i < textColumns ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ").trimEnd();
  return [line(header), ...rows.map(line)];
}

/** One line per agent: where a run's cost went, and how much each agent read from the cache and carried. */
function agentTable(agents: AgentUsage[], style: Style): string[] {
  const total = agents.reduce((sum, a) => sum + (a.costUsd ?? 0), 0);
  const rows = agents.map((a) => [
    a.role,
    a.model ? [a.model, a.effort].filter(Boolean).join("/") : "-",
    a.status,
    a.turns == null ? "-" : String(a.turns),
    tokens(a.cacheReadTokens),
    tokens(a.cacheWriteTokens),
    tokens(a.outputTokens),
    tokens(a.contextPeakTokens),
    a.costUsd == null ? "-" : `$${a.costUsd.toFixed(2)}`,
  ]);
  const [header, ...body] = columns(["agent", "model", "status", "turns", "cache read", "cache write", "output", "peak context", "cost"], rows, 3);
  return [style.title(`Agents ($${total.toFixed(2)})`), `  ${style.detail(header!)}`, ...body.map((l) => `  ${l}`)];
}

/**
 * `factory show <run> [file]`: a run's overview, or one file from its run folder. Read-only. Only
 * the overview is styled; a file comes back exactly as it is on disk.
 */
export function runShow(cwd: string, ref: string, file?: string, deps: Pick<RunDeps, "run" | "style"> = {}): string {
  const style = deps.style ?? plain;
  return withProject(
    cwd,
    ({ store, project }) => {
      if (file === undefined) return overview(runOverview(store, project, ref), style);
      // The raw file, never styled: it may be piped or copied.
      return runFile(store, project, ref, file).text;
    },
    deps.run,
  );
}
