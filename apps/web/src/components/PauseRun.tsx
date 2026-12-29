import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { useState } from "react";
import { api, type Continuation, type RunRow } from "../lib/api";
import { ended } from "../lib/states";
import { Button } from "./ui/button";

/** What becomes of a run once it is continued; a run waiting for a human keeps waiting. */
const afterContinue = (run: RunRow, continuation: Continuation): string => {
  if (run.state === "needs_human") return "Continued. It still waits for you.";
  if (run.state === "needs_info") return "Continued. It still waits for its author.";
  return {
    ready: `Continued. The worker takes it up again from ${run.state} shortly.`,
    paused: "Continued.",
    not_queued: `Continued. Issue #${run.issue} is no longer queued, so the worker leaves it until it is queued again.`,
    unsafe: `Continued. It was started with --unsafe, so the worker leaves it: continue it with \`factory run ${run.issue}\`.`,
    ended: "Continued.",
  }[continuation];
};

/**
 * Pause a run, or continue a paused one. Pausing stops the agent or checks working on it within
 * seconds and keeps the run where it is (worktree, branch, PR); the worker leaves it until it is
 * continued. Other runs carry on. Nothing to do for a run that has ended. `onDone` is told what was
 * done; without it, the button says so itself (a row of the Runs list has no place of its own for it).
 */
export function PauseRun({ run, onDone }: { run: RunRow; onDone?: (what: string) => void }) {
  const queryClient = useQueryClient();
  const [said, setSaid] = useState<string>();
  const act = useMutation({
    mutationFn: async (): Promise<string> => {
      if (run.pausedAt) return afterContinue(run, (await api.unpause(run)).continuation);
      const paused = await api.pause(run);
      if (paused.already) return "It was paused already.";
      return paused.driven ? "Paused. Its agent or checks stop within a few seconds; the run stays where it is." : "Paused. The worker leaves it until you continue it.";
    },
    onSuccess: (what) => {
      if (onDone) onDone(what);
      else setSaid(what);
      return queryClient.invalidateQueries();
    },
  });
  if (ended(run.state)) return null;
  const label = run.pausedAt ? "Continue" : "Pause";
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {/* aria-disabled, not disabled: a disabled button drops keyboard focus to the page while the request runs. */}
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          if (act.isPending) return;
          setSaid(undefined);
          act.mutate();
        }}
        aria-disabled={act.isPending}
        className="aria-disabled:opacity-50"
        aria-label={`${label} run ${run.id}`}
        title={run.pausedAt ? "Let the worker continue it from where it stopped" : "Stop working on it for now and keep it where it is"}
      >
        {run.pausedAt ? <Play aria-hidden /> : <Pause aria-hidden />} {label}
      </Button>
      {said && (
        <span className="text-xs text-muted-foreground" role="status">
          {said}
        </span>
      )}
      {act.error && (
        <span className="text-sm text-destructive" role="alert">
          {act.error.message}
        </span>
      )}
    </span>
  );
}
