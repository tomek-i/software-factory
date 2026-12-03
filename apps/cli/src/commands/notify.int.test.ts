import { driveIssue, FactoryEvents, openProject, type FactoryEvent } from "@factory/core";
import { describe, expect, it } from "vitest";
import { CliError } from "../context.js";
import { github, setup, TRIAGE } from "../../test/runs-setup.js";
import { runNotifyTest } from "./notify.js";

const NOTIFY = `notify:
  base_url: "https://laptop.example:4180"
  targets:
    - type: ntfy
      url: "https://ntfy.example/factory"
    - type: webhook
      url: "https://hooks.example/factory"
      events: [merged]
`;

/** A fake fetch that records where each message went; `failing` hosts answer 500. */
function fakeFetch(failing: string[] = []) {
  const sent: { host: string; headers: Record<string, string>; body: string }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const host = new URL(url).host;
    sent.push({ host, headers: init.headers as Record<string, string>, body: init.body as string });
    return new Response("", { status: failing.includes(host) ? 500 : 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

describe("notifications", () => {
  it("sends one message to each target that listens when a run stops for a person, with a link to it", async () => {
    const { root, fake, queue } = setup([{ output: TRIAGE }], "triage: human", NOTIFY);
    queue(12);
    const ctx = openProject(root);
    const { fetch, sent } = fakeFetch();
    try {
      const { outcome, run } = await driveIssue(ctx, 12, {}, { owner: "test", env: fake.env, github, notify: { fetch, env: {} } });

      expect(outcome).toMatchObject({ kind: "parked", state: "needs_human" });
      // The webhook listens to merges only.
      expect(sent.map((s) => s.host)).toEqual(["ntfy.example"]);
      expect(sent[0]!.headers).toMatchObject({ Title: "demo #12 waits for you", Click: `https://laptop.example:4180/runs/${ctx.project.id}/${run.id}` });
      expect(sent[0]!.body).toMatch(/^#12 Add the feature\nAt the triage gate: .+\nCost so far: \$\d+\.\d\d$/);
    } finally {
      ctx.store.close();
    }
  });

  it("carries on with the run when a message can't be sent, and says so", async () => {
    const { root, fake, queue } = setup([{ output: TRIAGE }], "triage: human", NOTIFY);
    queue(12);
    const ctx = openProject(root);
    const { fetch } = fakeFetch(["ntfy.example"]);
    const events = new FactoryEvents();
    const seen: FactoryEvent[] = [];
    events.on((e) => seen.push(e));
    try {
      const { outcome, run } = await driveIssue(ctx, 12, {}, { owner: "test", env: fake.env, github, events, notify: { fetch, env: {} } });

      expect(outcome).toMatchObject({ kind: "parked", state: "needs_human" });
      expect(run.lease_owner).toBeNull();
      expect(seen).toContainEqual({ type: "info", runId: run.id, message: "notification to ntfy (target 1) failed: HTTP 500" });
    } finally {
      ctx.store.close();
    }
  });

  it("factory notify test sends a sample to every target, whatever it listens to", async () => {
    const { dir } = setup([], "triage: human", NOTIFY);
    const { fetch, sent } = fakeFetch();

    const out = await runNotifyTest(dir, { fetch, env: {} });

    expect(out).toBe("Sent a test message to 2 notification targets:\n  ntfy (target 1): sent\n  webhook (target 2): sent");
    expect(sent.map((s) => s.host)).toEqual(["ntfy.example", "hooks.example"]);
  });

  it("factory notify test fails, naming the target, when one can't be reached", async () => {
    const { dir } = setup([], "triage: human", NOTIFY);
    const { fetch } = fakeFetch(["hooks.example"]);

    await expect(runNotifyTest(dir, { fetch, env: {} })).rejects.toThrow(
      new CliError("1 of 2 notification targets failed:\n  ntfy (target 1): sent\n  webhook (target 2): failed: HTTP 500"),
    );
  });

  it("factory notify test says how to set targets up when there are none", async () => {
    const { dir } = setup([], "triage: human");

    await expect(runNotifyTest(dir, { fetch: fakeFetch().fetch, env: {} })).rejects.toThrow(/No notification targets: add them under notify.targets/);
  });
});
