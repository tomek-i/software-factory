import { redactPaths } from "../util/redact.js";

/**
 * Folds Claude Code's `--output-format stream-json` lines into a summary of the agent run.
 * Unknown event types are ignored so newer CLI versions don't break parsing.
 */

export interface StreamSummary {
  sessionId?: string;
  /** From the final `result` event. */
  result?: {
    subtype: string;
    isError: boolean;
    text: string;
    costUsd?: number;
    inputTokens?: number;
    outputTokens?: number;
    /** Tokens read from and written to the prompt cache, summed over the session's model calls. */
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    numTurns?: number;
  };
  /**
   * How much the agent had in context on one model call: input plus cache read plus cache write.
   * The largest call and the last. Never from the `result` usage, which sums every call.
   */
  context?: { peak: number; last: number };
  /** Set when the subscription's usage limit rejected a request. */
  rateLimit?: { resetsAt?: string };
  /** Short human-readable lines describing what the agent did, for progress output. */
  activity: string[];
}

export const emptySummary = (): StreamSummary => ({ activity: [] });

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** `resetsAt` arrives as unix seconds (or occasionally an ISO string). */
function toIso(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value * 1000).toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return undefined;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function describeToolUse(block: Json, roots: string[]): string | undefined {
  if (block.type !== "tool_use" || typeof block.name !== "string") return undefined;
  const input = isObject(block.input) ? block.input : {};
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.path;
  // Shortened before the cut, so a deep path keeps its file name rather than the folders above it.
  // A search pattern is a regex or glob, not a path, so it is shown as given.
  const shown = typeof detail === "string" && detail !== input.pattern ? redactPaths(detail, { roots }) : detail;
  const text = typeof shown === "string" ? shown.replace(/\s+/g, " ").slice(0, 120) : "";
  return text ? `${block.name}: ${text}` : String(block.name);
}

/**
 * Apply one stream line to the summary. Returns activity lines produced by this line. Paths in them
 * under one of `roots` (the agent's folder, the repository) are shown relative to it, see redactPaths.
 */
export function applyStreamLine(summary: StreamSummary, line: string, roots: string[] = []): string[] {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(event)) return [];

  if (typeof event.session_id === "string") summary.sessionId = event.session_id;

  const produced: string[] = [];
  switch (event.type) {
    case "assistant": {
      const message = isObject(event.message) ? event.message : {};
      const content = Array.isArray(message.content) ? message.content : [];
      const usage = isObject(message.usage) ? message.usage : undefined;
      if (usage) {
        const size = (num(usage.input_tokens) ?? 0) + (num(usage.cache_read_input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0);
        if (size > 0) summary.context = { peak: Math.max(summary.context?.peak ?? 0, size), last: size };
      }
      for (const block of content) {
        if (!isObject(block)) continue;
        const tool = describeToolUse(block, roots);
        if (tool) produced.push(tool);
      }
      break;
    }
    case "rate_limit_event": {
      const info = isObject(event.rate_limit_info) ? event.rate_limit_info : event;
      if (info.status === "rejected") summary.rateLimit = { resetsAt: toIso(info.resetsAt) };
      break;
    }
    case "system": {
      if (event.subtype === "api_retry" && event.error === "rate_limit") {
        summary.rateLimit ??= { resetsAt: toIso(event.resetsAt) };
      }
      break;
    }
    case "result": {
      const usage = isObject(event.usage) ? event.usage : {};
      summary.result = {
        subtype: typeof event.subtype === "string" ? event.subtype : "unknown",
        isError: event.is_error === true,
        text: typeof event.result === "string" ? event.result : "",
        costUsd: num(event.total_cost_usd),
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
        cacheReadTokens: num(usage.cache_read_input_tokens),
        cacheWriteTokens: num(usage.cache_creation_input_tokens),
        numTurns: num(event.num_turns),
      };
      break;
    }
  }
  summary.activity.push(...produced);
  // Only the tail is ever shown; don't let a long session grow this without bound.
  if (summary.activity.length > 200) summary.activity.splice(0, summary.activity.length - 200);
  return produced;
}
