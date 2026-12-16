import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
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
 * continued. Other runs carry on. Nothing to do for a run that has ended. `onDone` says what was done.
 */
export function PauseRun({ run, onDone }: { run: RunRow; onDone?: (what: string) => void }) {
  const queryClient = useQueryClient();
  const act = useMutation({
    mutationFn: async (): Promise<string> => {
      if (run.pausedAt) return afterContinue(run, (await api.unpause(run)).continuation);
      const paused = await api.pause(run);
      if (paused.already) return "It was paused already.";
      return paused.driven ? "Paused. Its agent or checks stop within a few seconds; the run stays where it is." : "Paused. The worker leaves it until you continue it.";
    },
    onSuccess: (what) => {
      onDone?.(what);
      return queryClient.invalidateQueries();
    },
  });
  if (ended(run.state)) return null;
  const label = run.pausedAt ? "Continue" : "Pause";
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="outline"
        onClick={() => act.mutate()}
        disabled={act.isPending}
        aria-label={`${label} run ${run.id}`}
        title={run.pausedAt ? "Let the worker continue it from where it stopped" : "Stop working on it for now and keep it where it is"}
      >
        {run.pausedAt ? <Play aria-hidden /> : <Pause aria-hidden />} {label}
      </Button>
      {act.error && (
        <span className="text-sm text-destructive" role="alert">
          {act.error.message}
        </span>
      )}
    </span>
  );
}
