import { z } from "zod";

/** The most check slots the machine setting accepts: more would defeat the point of taking turns. */
export const MAX_CHECK_SLOTS = 16;

/**
 * Settings of this machine rather than of a repo (`machine.json` in the factory's per-user folder),
 * shared by every factory process on it: `serve`, `work`, `run` and the runs `serve` drives as
 * children. Loose, so a field a newer factory adds is kept.
 */
export const machineSettingsSchema = z.looseObject({
  /** How many runs may run their quality gate checks at once. */
  check_slots: z.number().int().min(1).max(MAX_CHECK_SLOTS).optional(),
});

export type MachineSettings = z.infer<typeof machineSettingsSchema>;
