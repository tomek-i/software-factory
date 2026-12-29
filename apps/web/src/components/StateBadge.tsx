import type { RunState } from "@factory/shared";
import { STATE_TONE, TONE_CLASS } from "../lib/states";
import { ago, cn } from "../lib/utils";
import { Badge } from "./ui/badge";

export function StateBadge({ state, className }: { state: RunState; className?: string }) {
  return <Badge className={cn("font-mono", TONE_CLASS[STATE_TONE[state]], className)}>{state}</Badge>;
}

/** A run at the quality gate whose checks wait for another run's to finish: every check slot on the machine is taken. */
export function CheckSlotBadge({ since }: { since: string }) {
  return (
    <Badge className="bg-amber-500/15 text-amber-700 dark:text-amber-300" title={`Since ${since}`}>
      waiting for a check slot ({ago(since)})
    </Badge>
  );
}

/** A run in the merge stage whose turn it isn't yet: runs of a project merge one at a time. */
export function MergeSlotBadge({ since, after }: { since: string; after?: number }) {
  return (
    <Badge className="bg-amber-500/15 text-amber-700 dark:text-amber-300" title={`Since ${since}`}>
      waiting to merge{after !== undefined && ` after #${after}`} ({ago(since)})
    </Badge>
  );
}

/** Paused by a person (Pause, or `factory pause`): unlike the usage-limit pause, it waits for them to continue it. */
export function PausedBadge({ since }: { since: string }) {
  return (
    <Badge className="bg-muted text-muted-foreground" title={`Paused since ${since}`}>
      paused by you ({ago(since)})
    </Badge>
  );
}
