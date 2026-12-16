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
