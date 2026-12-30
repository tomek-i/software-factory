import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../test/helpers.js";
import { isAlive } from "../util/process.js";
import { signIn } from "./sign-in.js";

const SESSION = `{ cookies: [{ name: "user", value: "demo", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" }], origins: [] }`;

/** Run `body` (Node code; `fs` and `out`, the session path, are there) as the sign-in command. */
function setup(body: string) {
  const dir = tempDir("sign-in-");
  writeFileSync(join(dir, "sign-in.cjs"), `const fs = require("fs"); const out = process.env.FACTORY_SESSION_FILE;\n${body}\n`);
  const session = join(dir, "session.json");
  const start = (more: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    signIn({ command: `"${process.execPath}" sign-in.cjs`, cwd: dir, port: 4701, portEnv: "APP_PORT", passEnv: ["SIGN_IN_TEST"], url: "http://127.0.0.1:4701/", session, logFile: join(dir, "sign-in.log"), ...more });
  return { dir, session, start };
}

describe("signIn", () => {
  it("gives the command the app's address and port and where to write the session, and no token", async () => {
    process.env.GH_TOKEN_FOR_SIGN_IN_TEST = "secret";
    process.env.SIGN_IN_TEST = "asked for";
    try {
      const { dir, session, start } = setup(`fs.writeFileSync("env.json", JSON.stringify(process.env)); fs.writeFileSync(out, JSON.stringify(${SESSION}));`);
      expect(await start()).toBeUndefined();
      expect(existsSync(session)).toBe(true);
      const env = JSON.parse(readFileSync(join(dir, "env.json"), "utf8")) as Record<string, string>;
      expect(env).toMatchObject({ FACTORY_APP_URL: "http://127.0.0.1:4701/", FACTORY_SESSION_FILE: session, APP_PORT: "4701", SIGN_IN_TEST: "asked for" });
      expect(env.GH_TOKEN_FOR_SIGN_IN_TEST).toBeUndefined();
    } finally {
      delete process.env.GH_TOKEN_FOR_SIGN_IN_TEST;
      delete process.env.SIGN_IN_TEST;
    }
  });

  it("says why there is no session, with the command's output after the first line", async () => {
    const failed = await setup(`console.log("on stdout"); console.error("on stderr"); process.exitCode = 3;`).start();
    expect(failed!.split("\n")[0]).toBe("the command ended with code 3");
    expect(failed).toContain("on stdout");
    expect(failed).toContain("on stderr");
    expect(await setup("").start()).toBe("the command wrote no session to $FACTORY_SESSION_FILE");
    expect(await setup(`fs.writeFileSync(out, "nope");`).start()).toBe("the session file is not valid JSON");
    expect(await setup(`fs.writeFileSync(out, JSON.stringify({ cookies: [], origins: [] }));`).start()).toBe("the session file holds no cookies or storage, so nobody is signed in");
  });

  it("does not take a session left from before for this command's", async () => {
    const { session, start } = setup("");
    writeFileSync(session, `{"cookies":[{}],"origins":[]}`);
    expect(await start()).toBe("the command wrote no session to $FACTORY_SESSION_FILE");
  });

  // On Windows nothing tells which processes an ended command had started.
  it.skipIf(process.platform === "win32")("stops what a command that went well left running", async () => {
    const { dir, start } = setup(
      `const child = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); child.unref();
       fs.writeFileSync("pid.txt", String(child.pid)); fs.writeFileSync(out, JSON.stringify(${SESSION}));`,
    );
    expect(await start()).toBeUndefined();
    const pid = Number(readFileSync(join(dir, "pid.txt"), "utf8"));
    for (let i = 0; i < 40 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(isAlive(pid)).toBe(false);
  });

  it("stops a command that takes too long, or is cancelled, and leaves nothing running", async () => {
    for (const how of ["timeout", "cancel"] as const) {
      const { dir, start } = setup(`fs.writeFileSync("pid.txt", String(process.pid)); setInterval(() => {}, 1000);`);
      const controller = new AbortController();
      const pending = start({ timeoutMs: how === "timeout" ? 3000 : 60_000, signal: controller.signal });
      const pidFile = join(dir, "pid.txt");
      while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8")) await new Promise((r) => setTimeout(r, 50));
      if (how === "cancel") controller.abort();
      expect(await pending).toBe(how === "timeout" ? "the command took longer than 3s and was stopped" : "capture was cancelled");
      const pid = Number(readFileSync(pidFile, "utf8"));
      for (let i = 0; i < 40 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 50));
      expect(isAlive(pid)).toBe(false);
    }
  });
});
