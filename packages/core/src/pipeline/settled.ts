import type { RunState } from "@factory/shared";
import type { RunEvent } from "../store/store.js";
import type { PullRequestCheck } from "../github/port.js";
import { feedbackDataOf, oneLine, type FeedbackData } from "./feedback.js";
import { quietMentions } from "./shared.js";

/** The loops back to the builder, by the stage they start from. */
export const SETTLED_LOOPS = ["gate", "review", "merge"] as const;
export type SettledLoop = (typeof SETTLED_LOOPS)[number];

/** Times the settler may decide about one loop of a run; the next stop there goes to a person. */
export const MAX_SETTLER_ROUNDS = 2;

/** What the settler decided about a loop stop, or why its decision did not count. */
export type SettledDecision =
  | "ANOTHER_ROUND"
  | "SEND_BACK"
  | "ACCEPT"
  | "HAND_TO_PERSON"
  /** It said ACCEPT for something it may not accept. */
  | "REFUSED"
  /** It failed, hit the usage limit or wrote nothing valid. */
  | "FAILED"
  /** It was not asked: it already had its rounds on this loop. */
  | "OUT_OF_ROUNDS";

/** The `data.settled` of the run event a settler's decision led to. The reason and instructions are agent text. */
export interface Settled {
  loop: SettledLoop;
  decision: SettledDecision;
  reason: string;
  /** What the stage it goes back to should do differently. */
  instructions?: string;
  /** SEND_BACK: where to. */
  to?: RunState;
  /** ACCEPT: the failed checks it accepted, and the commit they failed on. */
  accepted?: FeedbackData["checks"];
  commit?: string;
}

export function settledOf(event: Pick<RunEvent, "data">): Settled | undefined {
  const settled = (event.data as { settled?: Partial<Settled> } | null | undefined)?.settled;
  return settled && typeof settled.decision === "string" && typeof settled.loop === "string" && typeof settled.reason === "string" ? (settled as Settled) : undefined;
}

/** How often the settler has been asked about this loop, whatever came of it. */
export function settlerRounds(events: RunEvent[], loop: SettledLoop): number {
  return events.filter((e) => {
    const settled = settledOf(e);
    return settled?.loop === loop && settled.decision !== "OUT_OF_ROUNDS";
  }).length;
}

/** The settler's latest instructions given since `since`, for the stage it sent the run to. */
export function settlerInstructions(events: RunEvent[], since: string): Settled | undefined {
  const last = events.findLast((e) => e.created_at >= since && settledOf(e)?.instructions !== undefined);
  return last && settledOf(last);
}

/**
 * Whether the settler accepted this failure of this check, on exactly this commit, with nothing back
 * at the builder since. By its link too: a check that ran again and failed again is a new failure.
 */
export function isAccepted(events: RunEvent[], head: string, check: Pick<PullRequestCheck, "name" | "link">): boolean {
  return acceptances(events).some((s) => s.commit === head && (s.accepted ?? []).some((c) => c.name === check.name && c.link === check.link));
}

function acceptances(events: RunEvent[]): Settled[] {
  return events
    .slice(events.findLastIndex((e) => e.to_state === "build") + 1)
    .flatMap((e) => settledOf(e) ?? [])
    .filter((s) => s.decision === "ACCEPT");
}

/** The PR description's section on what the settler accepted; undefined when it accepted nothing. */
export function acceptedSection(events: RunEvent[]): string | undefined {
  const items = acceptances(events).flatMap((s) =>
    (s.accepted ?? []).map((c) => `- Check ${oneLine(c.name, 100)} ${c.bucket === "cancel" ? "was cancelled" : "failed"}${c.summary ? ` (${oneLine(c.summary)})` : ""}: ${s.reason}`),
  );
  if (items.length === 0) return undefined;
  return quietMentions(`## Accepted as it stands\nAn agent decided that these, which branch protection doesn't require, don't hold the merge.\n\n${[...new Set(items)].join("\n")}`);
}

/**
 * Why the engine refuses the settler's ACCEPT, or undefined when it may accept. A failed quality gate,
 * a finding the verifier confirmed (only critical and major ones are), a conflict and a failed re-check
 * never pass. What is left is the merge stage's failed checks that branch protection doesn't require,
 * which are only looked at once the quality gate and every required check passed.
 */
export function acceptProblem(loop: SettledLoop, data: unknown, openAlerts: () => number): string | undefined {
  if (loop === "gate") return "the quality gate failed";
  if (loop === "review") return "the verifier confirmed blocking findings";
  const feedback = feedbackDataOf(data);
  if (!feedback) return "the default branch could not be brought in cleanly";
  if (feedback.threads.length) return "review threads are open";
  if (!feedback.checks.length) return "there is nothing it could accept";
  return alertProblem(openAlerts);
}

/** Dismissing an alert is a person's call (see service/checks.ts), so passing one by is too. */
export function alertProblem(openAlerts: () => number): string | undefined {
  try {
    return openAlerts() ? "code scanning alerts are open on the PR" : undefined;
  } catch (err) {
    return `the PR's code scanning alerts could not be read (${oneLine((err as Error).message)})`;
  }
}

const DECISIONS: Record<SettledDecision, string> = {
  ANOTHER_ROUND: "another round",
  SEND_BACK: "sent back",
  ACCEPT: "accepted as it stands",
  HAND_TO_PERSON: "handed to a person",
  REFUSED: "handed to a person",
  FAILED: "handed to a person",
  OUT_OF_ROUNDS: "handed to a person",
};

/** One line for people: "settled by the agent: another round · <reason>". */
export function settledText(s: Settled): string {
  return `settled by the agent: ${s.decision === "SEND_BACK" && s.to ? `back to ${s.to}` : DECISIONS[s.decision]} · ${s.reason}`;
}
