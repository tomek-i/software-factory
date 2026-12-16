// One process of the check slots' cross-process test: waits until the start time in argv[4] (so
// both processes reach the gate at once, not as each finishes starting up), then runs the quality
// gate on the worktree in argv[2], writing round files to argv[3], with the one check in argv[5].
import { runQualityGate } from "../src/gate/gate.js";

const [worktreePath, roundDir, start, run] = process.argv.slice(2);
while (Date.now() < Number(start)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
const result = await runQualityGate({
  runId: `worker-${process.pid}`,
  worktreePath: worktreePath!,
  defaultBranch: "main",
  checks: [{ name: "record", run: run!, timeout_sec: 120, retries: 0 }],
  roundDir: roundDir!,
  gitleaks: false,
  slots: { pollMs: 50 },
});
if (!result.passed) process.exit(1);
