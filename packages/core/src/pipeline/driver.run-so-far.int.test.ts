import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { factoryConfigSchema } from "@factory/shared";
import { buildStep, setup, TRIAGE } from "../../test/driver-setup.js";
import { runDirOf } from "./shared.js";
import { RunMachine } from "./transitions.js";

const CONFIG = (extra = "") =>
  `version: 1\nchecks:\n  - name: feature\n    run: node check.js\ntrust:\n  authors: [alice]\ngates:\n  triage: human\n  review: human\n${extra}`;

/** A planted cost. The decimals keep it from matching part of a commit SHA in a task. */
const PLANTED_USD = 98765.43;

/** Each successful fake turn costs this (packages/core/test/fixtures/streams/success.jsonl). */
const TURN_USD = 0.0421;

const section = (stdin: string) => stdin.slice(stdin.indexOf("## Run so far"), stdin.indexOf("\n\n", stdin.indexOf("## Run so far")));

describe("PipelineDriver: the run so far in every agent's task", () => {
  for (const resume of [false, true]) {
    it(`tells each agent the cost from the store and its round, never from files${resume ? " (resumed builder)" : ""}`, async () => {
      const { driver, store, fake, root } = setup([{ output: TRIAGE() }, buildStep("broken"), buildStep("fixed")], {
        config: CONFIG(resume ? "builder:\n  resume_follow_ups: true\n" : ""),
      });
      const run = driver.startRun(12);
      await driver.drive(run.id);
      // An earlier, expensive turn as the store recorded it.
      const earlier = store.startAgentRun({ run_id: run.id, role: "builder", model: "opus", session_id: null, log_dir: "/logs" });
      store.finishAgentRun(earlier.id, { status: "error", cost_usd: 6 });
      // Files a branch or an agent could plant: they must change nothing.
      const dir = runDirOf(root, run.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "cost.json"), JSON.stringify({ costUsd: PLANTED_USD }));
      new RunMachine(store, factoryConfigSchema.parse({ version: 1 })).resume(run.id, "build", { comment: "go" });

      await driver.drive(run.id);

      const [triage, build, fix] = fake.calls();
      expect(fix!.argv.includes("--resume")).toBe(resume);
      expect(section(triage!.stdin)).toBe("## Run so far\nThis run has cost $0.00 so far.");
      expect(section(build!.stdin)).toBe(`## Run so far\nThis run has cost $${(6 + TURN_USD).toFixed(2)} so far.\nYou are working towards build round 1.`);
      // The gate failed once: the fix round is the gate loop's second attempt.
      expect(section(fix!.stdin)).toBe(
        `## Run so far\nThis run has cost $${(6 + 2 * TURN_USD).toFixed(2)} so far.\nYou are working towards build round 2. Loops used so far: quality gate attempt 2 of at most 5.`,
      );
      for (const call of fake.calls()) expect(call.stdin).not.toContain(String(PLANTED_USD));
    });
  }
});
