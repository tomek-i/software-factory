import { describe, expect, it, vi } from "vitest";
import { tempDir } from "../../test/helpers.js";

// Every slot file refuses to be created, as a folder without write permission does.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).endsWith(".lock")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return fs.writeFileSync(...args);
    },
  };
});

const { takeCheckSlot } = await import("./slots.js");

describe("takeCheckSlot on a folder it can't write", () => {
  it("fails with the reason rather than wait forever for a slot nobody holds", async () => {
    const dir = tempDir();
    await expect(takeCheckSlot({ dir, count: 2, pollMs: 10, busyLimitMs: 100 })).rejects.toThrow(/can't create a check slot file in .+ \(EACCES\)/);
  });
});
