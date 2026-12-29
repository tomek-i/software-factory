import { EventEmitter } from "node:events";
import type { RunState } from "@factory/shared";

/** Progress the engine reports while it works. The CLI prints these; the web UI will stream them. */
export type FactoryEvent =
  | { type: "run:state"; runId: string; from: RunState | null; to: RunState; reason: string }
  | { type: "agent:start"; runId: string; agentRunId: string; role: string; sessionId: string; resumed: boolean }
  | { type: "agent:activity"; runId: string; agentRunId: string; summary: string }
  | { type: "agent:end"; runId: string; agentRunId: string; role: string; status: string; costUsd: number | null }
  | { type: "gate:check"; runId: string; name: string; passed: boolean; durationMs: number }
  /** Every check slot on the machine is taken: the run waits for one (`gate/slots.ts`). */
  | { type: "gate:wait"; runId: string }
  /** A run that waited got its check slot. */
  | { type: "gate:slot"; runId: string }
  /** The run waits for its project's merge slot (`pipeline/merge-slot.ts`), after the run of issue `after`. */
  | { type: "merge:wait"; runId: string; after?: number }
  /** A run that waited got its turn to merge. */
  | { type: "merge:slot"; runId: string }
  | { type: "info"; runId: string; message: string };

export class FactoryEvents {
  private readonly emitter = new EventEmitter();

  emit(event: FactoryEvent): void {
    this.emitter.emit("event", event);
  }

  /** Returns an unsubscribe function. */
  on(listener: (event: FactoryEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }
}
