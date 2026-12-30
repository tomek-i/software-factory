import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capturePlanSchema, factoryConfigSchema } from "@factory/shared";
import { git, GIT_TEST_TIMEOUT, repoWithRemote, tempDir } from "../../test/helpers.js";
import { createWorktree } from "../git/worktrees.js";
import { runCommand, type CommandRunner } from "../util/exec.js";
import { chromiumInstalled } from "./browser.js";
import { playwrightCapture } from "./capture.js";

// Real apps and a real Chromium, as in capture.int.test.ts.
vi.setConfig({ testTimeout: 2.5 * GIT_TEST_TIMEOUT });
const available = await chromiumInstalled();

/**
 * An app behind a login that works as Clerk's development sites do: without a fresh token (the
 * `fresh` cookie) every page is redirected to the login site ($LOGIN_URL), which sends the browser
 * back with one. Who is signed in comes from the saved session (`user`). A page nobody is signed in
 * to says so as a console error, which the shots report.
 */
const APP = `const page = (user) => user ? "<h1>Hello " + user + "</h1>" : "<h1>Sign in</h1><script>console.error('signed out')</script>";
require("http").createServer((req, res) => {
  const url = new URL(req.url, "http://" + req.headers.host);
  const cookies = Object.fromEntries((req.headers.cookie ?? "").split("; ").map((c) => c.split("=")));
  if (url.pathname === "/favicon.ico") return res.end();
  if (url.pathname === "/crash") return req.destroy();
  if (url.searchParams.has("token")) return res.writeHead(307, { "set-cookie": "fresh=1; Path=/", location: url.pathname }).end();
  if (process.env.LOGIN_URL && !cookies.fresh) return res.writeHead(307, { location: process.env.LOGIN_URL + "?back=" + encodeURIComponent(url.href) }).end();
  res.setHeader("content-type", "text/html");
  res.end(page(cookies.user));
}).listen(Number(process.env.PORT), "127.0.0.1");
`;
const SIGN_IN = `const { hostname } = new URL(process.env.FACTORY_APP_URL);
const cookie = { name: "user", value: "demo", domain: hostname, path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" };
require("fs").writeFileSync(process.env.FACTORY_SESSION_FILE, JSON.stringify({ cookies: [cookie], origins: [] }));
`;

const servers: Server[] = [];
/** The folders captures wrote to, newest last. */
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  delete process.env.LOGIN_URL;
});

/** A local site; `hits` are the paths it was asked for. */
async function site(answer: (back: string, ...args: Parameters<RequestListener>) => void) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://site");
    hits.push(url.pathname);
    answer(url.searchParams.get("back") ?? "", req, res);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits };
}

async function capture(login: string, app: Partial<ReturnType<typeof appConfig>>, options: { signal?: AbortSignal; run?: CommandRunner; say?: string; path?: string } = {}) {
  // Without a login site the app never sends the browser away for a token.
  if (login) process.env.LOGIN_URL = `${login}/handshake`;
  const { root } = repoWithRemote({ "app.js": APP, "sign-in.js": SIGN_IN, ".gitignore": ".worktrees/\n" });
  const worktree = createWorktree({ root, runId: "r1", branch: "factory/1-x", defaultBranch: "main" });
  const outDir = join(tempDir(), "capture");
  dirs.push(outDir);
  const result = await playwrightCapture({ id: "p", name: "demo", repo_path: root, github_repo: "o/r", created_at: "" }, options.run).capture({
    runId: "r1",
    root,
    worktreePath: worktree.path,
    defaultBranch: "main",
    app: { ...appConfig(), ...app },
    plan: capturePlanSchema.parse({ pages: [{ name: "home", path: options.path ?? "/", screen: "existing" }], walkthrough: [{ action: "goto", path: options.path ?? "/", ...(options.say ? { say: options.say } : {}) }] }),
    outDir,
    ports: [],
    signal: options.signal,
  });
  // Whatever happened: no session is left behind, in the run folder or in the branch.
  expect(readdirSync(outDir).filter((f) => f.startsWith("session"))).toEqual([]);
  expect(git(worktree.path, "status", "--porcelain")).toBe("");
  return { result, outDir };
}

const appConfig = () => ({
  ...factoryConfigSchema.parse({ version: 1 }).app,
  start: `"${process.execPath}" app.js`,
  url: "http://127.0.0.1:{port}/",
  ready_timeout_sec: 60,
  env: ["LOGIN_URL"],
  // The schema wants https here; the guard itself doesn't care, so the test's sites can be plain http.
  allow_origins: [] as string[],
  sign_in: `"${process.execPath}" sign-in.js` as string | undefined,
});

describe.skipIf(!available)("playwrightCapture behind a login (real browser)", () => {
  it("shoots after and before signed in, passing through a listed login site, without a narrated video", async () => {
    const login = await site((back, _req, res) => res.writeHead(307, { location: `${back}?token=1` }).end());
    const narrate = join(tempDir("fake-narrate-"), "narrate.mjs");
    writeFileSync(narrate, "throw new Error('narrate must not run');");
    const { result } = await capture(login.origin, { allow_origins: [login.origin], narrate }, { say: "Hello." });

    expect(result).toMatchObject({ status: "captured", beforeProblem: undefined });
    const shots = [...result.pages[0]!.after, ...result.pages[0]!.before!];
    expect(shots).toHaveLength(4);
    // No "signed out" error: every page was the signed-in one.
    for (const shot of shots) expect(shot).toMatchObject({ file: expect.any(String) as string, signals: [] });
    expect(result.walkthrough).toMatchObject({ ran: 1, signals: [], video: expect.any(String) as string });
    expect(result.walkthrough!.problem).toBeUndefined();
    expect(result.walkthrough!.narrated).toBeUndefined();
    expect(result.walkthrough!.narrationProblem).toMatch(/^not narrated, as the app uses a site from app\.allow_origins/);
    expect(login.hits.length).toBeGreaterThan(0);
  });

  it("narrates with the same session when no login site is needed", async () => {
    // A stand-in for narrate.mjs that keeps what it was called with, and the session it could read.
    const narrate = join(tempDir("fake-narrate-"), "narrate.mjs");
    writeFileSync(
      narrate,
      `import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const after = (name) => args[args.indexOf(name) + 1];
const video = after("--out") + "/walkthrough.mp4";
writeFileSync(video, "video");
const user = JSON.parse(readFileSync(after("--storage-state"), "utf8")).cookies[0].value;
writeFileSync(new URL("seen.json", import.meta.url), JSON.stringify({ user, allows: args.includes("--allow-origin") }));
console.log(JSON.stringify({ ok: true, video }));
`,
    );
    const run: CommandRunner = (cmd, args, options) => (cmd === "ffmpeg" ? { code: 0, stdout: "", stderr: "" } : runCommand(cmd, args, options));
    const { result } = await capture("", { narrate }, { run, say: "Hello." });

    expect(result.walkthrough!.narrationProblem).toBeUndefined();
    expect(existsSync(result.walkthrough!.narrated!)).toBe(true);
    expect(JSON.parse(readFileSync(join(narrate, "..", "seen.json"), "utf8"))).toEqual({ user: "demo", allows: false });
  });

  it("never publishes a listed site's own page, nor a page that came through a site that isn't listed", async () => {
    const stays = await site((_back, _req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Log in</h1>"));
    const unlisted = await site((back, _req, res) => res.writeHead(307, { location: `${back}?token=1` }).end());
    const detour = await site((back, _req, res) => res.writeHead(307, { location: `${unlisted.origin}/x?back=${encodeURIComponent(back)}` }).end());
    // Its own page, for a moment: the browser goes back to the app by script, so only the video can show it.
    const flashes = await site((back, _req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`<h1>Log in</h1><script>location.href = ${JSON.stringify(`${back}?token=1`)}</script>`));

    const results = await Promise.all([stays, detour].map((login) => capture(login.origin, { allow_origins: [login.origin] })));
    for (const { result, outDir } of results) {
      for (const shot of [...result.pages[0]!.after, ...result.pages[0]!.before!]) expect(shot).toMatchObject({ error: "the page led away from the app, so it was not shot" });
      expect(result.walkthrough!.problem).toMatch(/^step 1 \(goto \/\) left the app; the video was discarded/);
      expect(result.walkthrough!.video).toBeUndefined();
      expect(existsSync(join(outDir, "walkthrough.webm"))).toBe(false);
    }
    expect(unlisted.hits.length).toBeGreaterThan(0);

    const { result } = await capture(flashes.origin, { allow_origins: [flashes.origin] });
    expect(result.walkthrough!.problem).toContain("the video was discarded");
    expect(result.walkthrough!.video).toBeUndefined();
  });

  it("leaves the query out of the error of a page that doesn't load", async () => {
    const { result } = await capture("", {}, { path: "/crash?token=secret" });
    const { error, signals } = result.pages[0]!.after[0]!;
    expect(error).toMatch(/\/crash\?\.\.\./);
    expect(signals.join()).toMatch(/\/crash\?\.\.\./);
    expect(result.walkthrough!.problem).toMatch(/^step 1 .*\/crash\?\.\.\./);
    // The step itself is named as the plan has it.
    expect(JSON.stringify([error, signals, result.walkthrough!.problem!.replace("goto /crash?token=secret", "")])).not.toContain("secret");
  });

  it("takes no screenshots when the sign-in fails, and says why", async () => {
    const { result } = await capture("http://127.0.0.1:1", { sign_in: `"${process.execPath}" -e "console.error('no such user'); process.exit(2)"` });
    expect(result).toMatchObject({ status: "failed", pages: [] });
    const lines = result.problem!.split("\n");
    expect(lines[0]).toBe("the sign-in failed (after): the command ended with code 2");
    expect(lines.slice(1).join("\n")).toContain("no such user");
  });

  it("deletes the session when the factory exits while it is in use", async () => {
    const seen: boolean[] = [];
    const login = await site((back, _req, res) => {
      if (!seen.length) {
        const file = join(dirs.at(-1)!, "session-after.json");
        seen.push(existsSync(file));
        // What process.exit runs, without ending the test: the session's listener is the last one.
        process.listeners("exit").at(-1)!(0);
        seen.push(existsSync(file));
      }
      res.writeHead(307, { location: `${back}?token=1` }).end();
    });
    await capture(login.origin, { allow_origins: [login.origin] });
    expect(seen).toEqual([true, false]);
  });

  it("deletes the session when capture is cancelled after signing in", async () => {
    const controller = new AbortController();
    const login = await site((_back, _req, res) => {
      controller.abort();
      res.end();
    });
    const { result } = await capture(login.origin, { allow_origins: [login.origin] }, { signal: controller.signal });
    expect(result).toMatchObject({ status: "failed", problem: "capture was cancelled" });
  });
});
