import { sendTestNotification, type CommandRunner, type NotifyDeps } from "@factory/core";
import { CliError, withProjectAsync } from "../context.js";
import { plain, type Style } from "../style.js";

/**
 * `factory notify test`: a sample message to every target in the config on the default branch.
 * Fails when one of them could not be reached, so a script can tell.
 */
export async function runNotifyTest(cwd: string, deps: NotifyDeps & { run?: CommandRunner; style?: Style } = {}): Promise<string> {
  const style = deps.style ?? plain;
  const sent = await withProjectAsync(cwd, (ctx) => sendTestNotification(ctx, deps), deps.run);
  const lines = sent.map(({ target, error }) => (error ? `  ${target}: ${style.error("failed")}: ${error}` : `  ${target}: ${style.success("sent")}`));
  const failed = sent.filter((s) => s.error).length;
  if (failed) throw new CliError([`${failed} of ${sent.length} notification targets failed:`, ...lines].join("\n"));
  return [`Sent a test message to ${sent.length} notification target${sent.length === 1 ? "" : "s"}:`, ...lines].join("\n");
}
