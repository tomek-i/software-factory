import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_CHECK_SLOTS, machineSettingsSchema, type MachineSettings } from "@factory/shared";
import { factoryDataDir } from "./github/attachments.js";

/**
 * Settings of this machine, next to the project list: limits every factory process on it must
 * agree on, which a repo's `.factory/config.yaml` can't hold.
 */

export const DEFAULT_CHECK_SLOTS = 1;
/** Overrides `check_slots` in `machine.json` for every process that inherits it. */
export const CHECK_SLOTS_ENV = "FACTORY_CHECK_SLOTS";

export function machineSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(factoryDataDir(env), "machine.json");
}

/**
 * The file's settings, or none when it is missing or not valid: a broken file must not stop the
 * factory, and the defaults are the safe choice.
 */
export function readMachineSettings(env: NodeJS.ProcessEnv = process.env): MachineSettings {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(machineSettingsPath(env), "utf8"));
  } catch {
    return {};
  }
  const parsed = machineSettingsSchema.safeParse(data);
  return parsed.success ? parsed.data : {};
}

/**
 * Why the check slot setting was not used, when it wasn't: an invalid `FACTORY_CHECK_SLOTS` or
 * `machine.json`. Undefined when they are valid or not set.
 */
export function machineSettingsProblem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env[CHECK_SLOTS_ENV];
  if (override !== undefined && override !== "") {
    const n = Number(override);
    if (!Number.isInteger(n) || n < 1 || n > MAX_CHECK_SLOTS) return `${CHECK_SLOTS_ENV}=${JSON.stringify(override)} is not a whole number from 1 to ${MAX_CHECK_SLOTS}, so it was ignored`;
    return undefined;
  }
  const file = machineSettingsPath(env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return `${file} is not valid JSON, so check_slots is ${DEFAULT_CHECK_SLOTS}`;
  }
  const parsed = machineSettingsSchema.safeParse(data);
  if (parsed.success) return undefined;
  return `${file} is not valid (${parsed.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}), so check_slots is ${DEFAULT_CHECK_SLOTS}`;
}

/** How many runs on this machine may run their checks at once. */
export function checkSlotCount(env: NodeJS.ProcessEnv = process.env): number {
  const override = env[CHECK_SLOTS_ENV];
  if (override !== undefined && override !== "") {
    const n = Number(override);
    if (Number.isInteger(n) && n >= 1 && n <= MAX_CHECK_SLOTS) return n;
  }
  return readMachineSettings(env).check_slots ?? DEFAULT_CHECK_SLOTS;
}
