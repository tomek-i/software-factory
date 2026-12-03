import { driveAsChild, openProject } from "@factory/core";
import { CliError } from "../context.js";
import { refuseRunningOnItself } from "../self.js";

/** Whole issue number from the command line. */
function issueNumber(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new CliError(`--issue must be an issue number, not "${value}"`);
  return n;
}

/**
 * The hidden `factory drive-run`: drives one run for `factory serve`, which starts it as a child
 * process and talks to it over IPC (see childDrive). Not for use by hand.
 */
export async function runDriveChild(options: { repo: string; issue: string; owner: string; run?: string }): Promise<void> {
  if (!process.send) throw new CliError("drive-run is started by `factory serve`; to drive a run yourself, use `factory run <issue>`.");
  refuseRunningOnItself(options.repo);
  const ctx = openProject(options.repo);
  try {
    await driveAsChild(ctx, { issue: issueNumber(options.issue), runId: options.run, owner: options.owner });
  } finally {
    ctx.store.close();
  }
}
