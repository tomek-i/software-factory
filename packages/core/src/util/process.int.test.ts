import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { isAlive, killTree } from "./process.js";

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !isAlive(pid);
}

describe("killTree", () => {
  it("kills a grandchild too, not only the direct children", async () => {
    const leaf = "console.log(process.pid); setTimeout(() => {}, 60000)";
    const middle = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(leaf)}], { stdio: "inherit" }); setTimeout(() => {}, 60000)`;
    const root = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(middle)}], { stdio: "inherit" }); setTimeout(() => {}, 60000)`;
    const child = spawn(process.execPath, ["-e", root], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    const [chunk] = (await once(child.stdout, "data")) as [Buffer];
    const grandchild = Number(chunk.toString());
    expect(isAlive(grandchild)).toBe(true);

    killTree(child.pid!);

    expect(await gone(child.pid!)).toBe(true);
    expect(await gone(grandchild)).toBe(true);
  });
});
