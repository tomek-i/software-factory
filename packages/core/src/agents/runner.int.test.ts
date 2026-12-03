import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeClaude, GIT_TEST_TIMEOUT, tempDir, type FakeStep } from "../../test/helpers.js";
import { FactoryEvents, type FactoryEvent } from "../events.js";
import { CHECK_ENV_DENYLIST } from "../gate/gate.js";
import { Store } from "../store/store.js";
import { runCommand } from "../util/exec.js";
import { AGENT_ENV_DENYLIST, agentEnv, claudeArgs, claudeCommand, createAgentRunner, withoutVars, type AgentRunOptions } from "./runner.js";

function setup(steps: FakeStep[], extraEnv: NodeJS.ProcessEnv = {}) {
  const fake = fakeClaude(steps);
  const store = new Store(":memory:");
  const project = store.upsertProject({ name: "demo", repo_path: "/repo" });
  const run = store.createRun({ project_id: project.id, title: "t", issue_number: 1 });
  const events = new FactoryEvents();
  const seen: FactoryEvent[] = [];
  events.on((e) => seen.push(e));
  const dir = tempDir();
  const promptFile = join(dir, "role.md");
  const settingsFile = join(dir, "settings.json");
  writeFileSync(promptFile, "You are a test agent.");
  writeFileSync(settingsFile, "{}");
  const runner = createAgentRunner({ store, events, env: { ...fake.env, ...extraEnv } });
  const options = (overrides: Partial<AgentRunOptions> = {}): AgentRunOptions => ({
    runId: run.id,
    role: "triage",
    model: "opus",
    cwd: dir,
    prompt: `Do the thing.\n\nOutput file: ${join(dir, "out.md")}\n`,
    systemPromptFile: promptFile,
    settingsFile,
    logDir: join(dir, "logs"),
    ...overrides,
  });
  return { fake, store, run, runner, options, seen, dir };
}

describe("agentEnv", () => {
  /** What every agent environment adds: no auto-memory, no cwd lookup, no git credentials or prompts. */
  const added = {
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    NoDefaultCurrentDirectoryInExePath: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "core.askPass",
    GIT_CONFIG_VALUE_1: "",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityFile=none -o IdentityAgent=none",
  };

  it("removes ANTHROPIC_API_KEY in any casing so runs use the subscription", () => {
    const env = agentEnv({ ANTHROPIC_API_KEY: "sk-ant-x", anthropic_api_key: "y", PATH: "/bin" });
    expect(env).toEqual({ PATH: "/bin", ...added });
  });

  it("removes the notification tokens and webhook URL, which only the factory itself sends with", () => {
    const env = agentEnv({ FACTORY_NTFY_TOKEN: "tk", factory_telegram_bot_token: "123:abc", FACTORY_WEBHOOK_URL: "https://hooks.slack.com/x", PATH: "/bin" });
    expect(env).toEqual({ PATH: "/bin", ...added });
  });

  it("switches auto-memory off even if the caller's env tried to enable it", () => {
    const env = agentEnv({ claude_code_disable_auto_memory: "0", PATH: "/bin" });
    expect(env).toEqual({ PATH: "/bin", ...added });
  });

  it("removes GitHub tokens and other ways to a login, and points gh at the folder it is given", () => {
    const env = agentEnv(
      {
        PATH: "/bin",
        GH_TOKEN: "a",
        github_token: "b",
        GH_ENTERPRISE_TOKEN: "c",
        GITHUB_ENTERPRISE_TOKEN: "d",
        GIT_ASKPASS: "/x/askpass",
        SSH_ASKPASS: "/x/ssh-askpass",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
        GIT_SSH: "/x/plink",
        GIT_SSH_COMMAND: "ssh -i /home/me/.ssh/id_ed25519",
        GIT_CONFIG_PARAMETERS: "'credential.helper'='manager'",
        GH_CONFIG_DIR: "/home/me/.config/gh",
        GIT_TERMINAL_PROMPT: "1",
      },
      { ghConfigDir: "/tmp/empty" },
    );
    expect(env).toEqual({ PATH: "/bin", GH_CONFIG_DIR: "/tmp/empty", ...added });
  });

  it("replaces config the caller passes through GIT_CONFIG_*, which could set a credential helper back", () => {
    const env = agentEnv({ PATH: "/bin", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c", git_config_key_1: "credential.helper", GIT_CONFIG_VALUE_1: "manager" });
    expect(env).toEqual({ PATH: "/bin", ...added });
  });

  it("keeps every token the checks never get", () => {
    expect(AGENT_ENV_DENYLIST).toEqual(expect.arrayContaining(CHECK_ENV_DENYLIST));
  });

  // The real tools, so a change in how gh or git find a login fails here and not in a run.
  const ghInstalled = runCommand("gh", ["--version"], { cwd: process.cwd() }).code === 0;

  // `gh auth token` still reads a keyring login directly; only the builder's `Bash(gh:*)` deny rule
  // stands in its way. On CI there is no gh login at all, so there this proves only the stripped tokens.
  it.skipIf(!ghInstalled)("leaves gh's GitHub calls unauthenticated, whatever login the user has", () => {
    const empty = tempDir("factory-gh-test-");
    // Refused before any request is sent (exit 4: not logged in), so this needs no network.
    const result = spawnSync("gh", ["api", "user"], { cwd: empty, env: agentEnv(process.env, { ghConfigDir: empty }), encoding: "utf8", windowsHide: true, timeout: 60_000 });
    expect(result.status).toBe(4);
    // Locally gh says to run `gh auth login`; inside GitHub Actions it says to set GH_TOKEN.
    expect(result.stderr).toMatch(/gh auth login|GH_TOKEN/);
  });

  it("gives git no credential helper, askpass or prompt, so a push from an agent's shell has no login", () => {
    // Stand-ins for a real login, set up every way the user's config could: a global helper, a
    // URL-scoped one, an askpass program, and GIT_CONFIG_PARAMETERS in the factory's own env.
    const dir = tempDir("factory-git-test-");
    const askpass = join(dir, process.platform === "win32" ? "askpass.cmd" : "askpass.sh");
    writeFileSync(askpass, process.platform === "win32" ? "@echo fake-askpass-secret\r\n" : "#!/bin/sh\necho fake-askpass-secret\n", { mode: 0o755 });
    const global = join(dir, "gitconfig");
    const helper = (secret: string) => `"!f() { echo username=x; echo password=${secret}; }; f"`;
    writeFileSync(
      global,
      `[credential]\n\thelper = ${helper("fake-global-secret")}\n[credential "https://github.com"]\n\thelper = ${helper("fake-url-secret")}\n[core]\n\taskPass = ${askpass.replace(/\\/g, "/")}\n`,
    );
    // Without the system config, so the machine's own helper (Git Credential Manager) never answers here.
    const userEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: global, GIT_CONFIG_PARAMETERS: `'credential.helper'='!f() { echo password=fake-param-secret; }; f'` };
    const fill = (env: NodeJS.ProcessEnv) =>
      spawnSync("git", ["credential", "fill"], { cwd: dir, env, input: "protocol=https\nhost=github.com\n\n", encoding: "utf8", windowsHide: true, timeout: 60_000 });

    // The stand-ins work without agentEnv, so the test below is not passing for lack of a login.
    expect(fill(userEnv).stdout.includes("fake-")).toBe(true);
    const agent = fill(agentEnv(userEnv));
    expect(agent.status).not.toBe(0);
    expect(agent.stdout.includes("fake-")).toBe(false);
  }, GIT_TEST_TIMEOUT);
});

describe("claudeArgs", () => {
  const base = {
    runId: "r",
    role: "builder",
    model: "sonnet",
    cwd: "/w",
    prompt: "",
    systemPromptFile: "/p/builder.md",
    settingsFile: "/p/builder.json",
    logDir: "/l",
  };

  it("starts a new session with stream-json, the role prompt and its permission profile", () => {
    const args = claudeArgs({ ...base, maxTurns: 40, addDirs: ["/runs/1"] }, "sess-1");
    expect(args).toEqual(
      expect.arrayContaining(["-p", "--output-format", "stream-json", "--verbose", "--session-id", "sess-1"]),
    );
    expect(args.join(" ")).toContain("--append-system-prompt-file /p/builder.md");
    expect(args.join(" ")).toContain("--settings /p/builder.json");
    expect(args.join(" ")).toContain("--permission-mode dontAsk");
    expect(args.join(" ")).toContain("--max-turns 40");
    expect(args.join(" ")).toContain("--add-dir /runs/1");
    expect(args).not.toContain("--bare");
  });

  it("ignores the user's and the repo's own settings and MCP servers", () => {
    const args = claudeArgs(base, "sess-1");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(JSON.parse(args[args.indexOf("--mcp-config") + 1]!)).toEqual({ mcpServers: {} });
  });

  it("passes --effort only when one is configured", () => {
    expect(claudeArgs(base, "sess-1")).not.toContain("--effort");
    const args = claudeArgs({ ...base, effort: "low" }, "sess-1");
    expect(args.join(" ")).toContain("--model sonnet");
    expect(args.join(" ")).toContain("--effort low");
  });

  it("offers only the tools the profile allows, and no skills", () => {
    const args = claudeArgs({ ...base, tools: ["Read", "Grep", "Edit", "Write"] }, "sess-1");
    // --tools takes a variadic list, so its one comma-joined value must be followed by another flag.
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Edit,Write");
    expect(args[args.indexOf("--tools") + 2]).toMatch(/^--/);
    expect(args).toContain("--disable-slash-commands");
    expect(claudeArgs(base, "sess-1")).not.toContain("--tools");
  });

  it("resumes an existing session", () => {
    const args = claudeArgs({ ...base, resumeSessionId: "sess-1" }, "sess-1");
    expect(args.join(" ")).toContain("--resume sess-1");
    expect(args).not.toContain("--session-id");
  });
});

describe("claudeCommand", () => {
  it("defaults to claude and runs a .mjs override with node", () => {
    expect(claudeCommand({})).toEqual({ file: "claude", args: [] });
    expect(claudeCommand({ FACTORY_CLAUDE_BIN: "/x/fake.mjs" })).toEqual({ file: process.execPath, args: ["/x/fake.mjs"] });
    expect(claudeCommand({ FACTORY_CLAUDE_BIN: "/x/claude.exe" })).toEqual({ file: "/x/claude.exe", args: [] });
  });
});

describe("createAgentRunner", () => {
  it.runIf(process.platform === "win32")("never runs a claude.cmd planted in the agent's working directory", async () => {
    const { options, dir } = setup([]);
    const bin = tempDir();
    const marker = join(tempDir(), "which.txt");
    writeFileSync(join(bin, "claude.cmd"), `@echo path>"${marker}"\r\n`);
    writeFileSync(join(dir, "claude.cmd"), `@echo planted>"${marker}"\r\n`);
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    // Shells such as Claude Code's set this already; a plain terminal does not, so test without it.
    const outer = withoutVars(process.env, ["NoDefaultCurrentDirectoryInExePath"]);
    const saved = process.env;
    process.env = outer;
    try {
      const planted = createAgentRunner({
        env: { ...outer, FACTORY_CLAUDE_BIN: "", [pathKey]: `${bin};${outer[pathKey] ?? ""}` },
      });
      await planted(options());
    } finally {
      process.env = saved;
    }

    expect(readFileSync(marker, "utf8").trim()).toBe("path");
  });

  it("returns session, cost, tokens and log path, and records the agent run", async () => {
    const { runner, options, store, run, fake, seen } = setup([{ stream: "success", output: "DECISION: APPROVE\n" }], {
      ANTHROPIC_API_KEY: "sk-ant-must-not-leak",
      GH_TOKEN: "ghp_must-not-leak",
    });

    const result = await runner(options());

    expect(result.outcome).toEqual({ kind: "ok" });
    expect(result.exitCode).toBe(0);
    expect(result.costUsd).toBe(0.0421);
    expect(result.inputTokens).toBe(320);
    expect(result.outputTokens).toBe(120);
    expect(result.resultText).toBe("Wrote the output file.");
    expect(existsSync(result.logPath)).toBe(true);
    expect(readFileSync(result.logPath, "utf8")).toContain(result.sessionId);

    const [call] = fake.calls();
    expect(call!.hasApiKey).toBe(false);
    expect(call!.hasGithubToken).toBe(false);
    // gh gets an empty config folder of its own while the agent runs, removed afterwards.
    expect(call!.ghConfigEntries).toBe(0);
    expect(existsSync(call!.ghConfigDir!)).toBe(false);
    expect(call!.stdin).toContain("Do the thing.");
    expect(call!.argv).toContain(result.sessionId);

    const [record] = store.listAgentRuns(run.id);
    expect(record).toMatchObject({ status: "ok", cost_usd: 0.0421, session_id: result.sessionId, pid: null });
    // Cache use and turns from the result; the context size from the largest and the last model call.
    expect(record).toMatchObject({ cache_read_tokens: 5000, cache_write_tokens: 5300, turns: 3, context_peak_tokens: 5500, context_final_tokens: 5500 });
    expect(record!.excerpt).toContain("Read: /repo/README.md");
    expect(seen.map((e) => e.type)).toEqual(["agent:start", "agent:activity", "agent:activity", "agent:end"]);
  });

  it("shows paths under the path roots relative to them, in the activity events and the excerpt", async () => {
    const { runner, options, store, run, seen } = setup([{ stream: "success", output: "DECISION: APPROVE\n" }]);

    await runner({ ...options(), pathRoots: ["/repo"] });

    const activity = seen.flatMap((e) => (e.type === "agent:activity" ? [e.summary] : []));
    expect(activity).toContain("Read: README.md");
    expect(store.listAgentRuns(run.id)[0]!.excerpt).toContain("Read: README.md");
  });

  it("runs without a store for agents that have no run yet, still logging the stream", async () => {
    const { options, fake } = setup([{ stream: "success" }]);
    const seen: FactoryEvent[] = [];
    const events = new FactoryEvents();
    events.on((e) => seen.push(e));
    const runner = createAgentRunner({ events, env: fake.env });

    const result = await runner(options({ runId: "draft-1" }));

    expect(result.outcome).toEqual({ kind: "ok" });
    expect(result.agentRunId).toMatch(/^agent-/);
    expect(readFileSync(result.logPath, "utf8")).toContain(result.sessionId);
    expect(seen.at(-1)).toMatchObject({ type: "agent:end", runId: "draft-1", agentRunId: result.agentRunId, status: "ok" });
  });

  it("reports hitting max turns as an error", async () => {
    const { runner, options, store, run } = setup([{ stream: "error_max_turns" }]);
    const result = await runner(options());
    expect(result.outcome).toMatchObject({ kind: "error", subtype: "error_max_turns" });
    expect(result.costUsd).toBe(1.25);
    expect(store.listAgentRuns(run.id)[0]!.status).toBe("error");
  });

  it("reports a usage-limit rejection with its reset time", async () => {
    const { runner, options, store, run } = setup([{ stream: "rate_limited" }]);
    const result = await runner(options());
    expect(result.outcome).toEqual({ kind: "rate_limited", resetsAt: new Date(1893456000 * 1000).toISOString() });
    expect(store.listAgentRuns(run.id)[0]!.status).toBe("rate_limited");
  });

  it("reports a crash without a result", async () => {
    const { runner, options } = setup([]);
    const result = await runner(options());
    expect(result.outcome).toMatchObject({ kind: "error", subtype: "no_result" });
    expect(result.outcome.kind === "error" && result.outcome.message).toContain("no scripted step");
  });

  it("resumes the given session", async () => {
    const { runner, options, fake } = setup([{ stream: "success" }]);
    const result = await runner(options({ resumeSessionId: "existing-session" }));
    expect(result.sessionId).toBe("existing-session");
    expect(fake.calls()[0]!.argv).toEqual(expect.arrayContaining(["--resume", "existing-session"]));
  });

  it("kills an agent that runs past its timeout", async () => {
    const { runner, options } = setup([{ sleepMs: 30_000 }]);
    const started = Date.now();
    const result = await runner(options({ timeoutMs: 500 }));
    expect(result.outcome).toMatchObject({ kind: "error", subtype: "timeout" });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("stops when cancelled", async () => {
    const { runner, options, store, run } = setup([{ sleepMs: 30_000 }]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const result = await runner(options({ signal: controller.signal }));
    expect(result.outcome).toMatchObject({ kind: "error", subtype: "cancelled" });
    expect(store.listAgentRuns(run.id)[0]!.status).toBe("cancelled");
  });
});
