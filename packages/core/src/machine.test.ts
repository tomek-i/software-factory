import { mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test/helpers.js";
import { CHECK_SLOTS_ENV, checkSlotCount, machineSettingsPath } from "./machine.js";

function machine(content?: string): NodeJS.ProcessEnv {
  const dir = tempDir();
  const env = { FACTORY_DATA_DIR: dir };
  mkdirSync(dir, { recursive: true });
  if (content !== undefined) writeFileSync(machineSettingsPath(env), content);
  return env;
}

describe("checkSlotCount", () => {
  it("is 1 without a machine.json", () => {
    expect(checkSlotCount(machine())).toBe(1);
  });

  it("reads check_slots from machine.json", () => {
    expect(checkSlotCount(machine(JSON.stringify({ check_slots: 2 })))).toBe(2);
  });

  it("falls back to 1 on a file it can't use", () => {
    expect(checkSlotCount(machine("{ not json"))).toBe(1);
    expect(checkSlotCount(machine(JSON.stringify({ check_slots: 0 })))).toBe(1);
    expect(checkSlotCount(machine(JSON.stringify({ check_slots: "2" })))).toBe(1);
  });

  it("takes the environment over the file, when the value is valid", () => {
    expect(checkSlotCount({ ...machine(JSON.stringify({ check_slots: 2 })), [CHECK_SLOTS_ENV]: "3" })).toBe(3);
    expect(checkSlotCount({ ...machine(JSON.stringify({ check_slots: 2 })), [CHECK_SLOTS_ENV]: "many" })).toBe(2);
  });
});
