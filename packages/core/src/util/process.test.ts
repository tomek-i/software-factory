import { describe, expect, it } from "vitest";
import { descendants } from "./process.js";

describe("descendants", () => {
  const table = ["    1     0", "  100     1", "  200   100", "  201   100", "  300   200", "  400   300", "  999     1", ""].join("\n");

  it("finds processes at every depth, parents first, and none outside the tree", () => {
    expect(descendants(table, 100)).toEqual([200, 201, 300, 400]);
  });

  it("finds nothing below a leaf, an unknown pid or an empty table", () => {
    expect(descendants(table, 400)).toEqual([]);
    expect(descendants(table, 12345)).toEqual([]);
    expect(descendants("", 100)).toEqual([]);
  });
});
