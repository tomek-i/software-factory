import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "../../test/helpers.js";

// Windows refuses a slot file for a moment while a virus scanner reads it.
const refusals = vi.hoisted(() => ({ left: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]).endsWith(".lock") && refusals.left-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return fs.rmSync(...args);
    },
  };
});

const { takeCheckSlot } = await import("./slots.js");

describe("releasing a slot whose file is busy", () => {
  it("does not throw, and frees the slot as soon as the file lets go", async () => {
    const dir = tempDir();
    const slot = await takeCheckSlot({ dir, count: 1 });
    refusals.left = 2;

    slot.release();

    expect(existsSync(slot.file)).toBe(true);
    await expect.poll(() => existsSync(slot.file), { timeout: 5_000 }).toBe(false);
  });
});
