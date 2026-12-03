import { sampleNotification } from "../notify/message.js";
import { notifyAll, type NotifyDeps, type Sent } from "../notify/notify.js";
import type { CommandRunner } from "../util/exec.js";
import { ServiceError } from "./errors.js";
import { trustedConfig, type ServiceContext } from "./runs.js";

/**
 * `factory notify test`: a sample message to every target of the config on the default branch,
 * whatever events it listens to. Each target's result, sent or why not.
 */
export async function sendTestNotification(ctx: ServiceContext, deps: NotifyDeps & { run?: CommandRunner } = {}): Promise<Sent[]> {
  const config = trustedConfig(ctx.project, ctx.config, deps.run);
  if (config.notify.targets.length === 0) {
    throw new ServiceError("No notification targets: add them under notify.targets in .factory/config.yaml on the default branch.");
  }
  return notifyAll(config.notify, sampleNotification(ctx.project, config), deps, true);
}
