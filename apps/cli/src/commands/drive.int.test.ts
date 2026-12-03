import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childDrive, FactoryEvents, openProject, type DriveNotice, type FactoryEvent } from "@factory/core";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../../../packages/core/test/helpers.js";
import { setup, TRIAGE } from "../../test/runs-setup.js";

const here = dirname(fileURLToPath(import.meta.url));
// The CLI from its sources, as `pnpm factory` runs it: tsx's loader, workspace packages as TypeScript.
const entry = join(here, "..", "main.ts");
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("factory drive-run", () => {
  it("drives a run in a child process for factory serve, reporting its progress, and gives the lease back", async () => {
    const { root, queue, fake } = setup([{ output: TRIAGE }], "triage: human");
    queue(12);
    const ctx = openProject(root);
    const events = new FactoryEvents();
    const seen: FactoryEvent[] = [];
    events.on((e) => seen.push(e));
    const notices: DriveNotice["type"][] = [];
    // No GitHub login in the child: a real gh call fails at once, rather than reach GitHub.
    const env: NodeJS.ProcessEnv = { ...process.env, ...fake.env, GH_CONFIG_DIR: tempDir() };
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"]) delete env[name];
    const drive = childDrive({ entry, execArgv: ["--conditions=source", "--import", loader] });

    try {
      const { outcome, run } = await drive(ctx, 12, { retriage: false }, { owner: "serve-test", env, events, onNotice: (n) => notices.push(n.type) });

      expect(outcome).toMatchObject({ kind: "parked", state: "needs_human" });
      expect(run).toMatchObject({ issue_number: 12, state: "needs_human", waiting_gate: "triage", lease_owner: null });
      expect(notices).toContain("started");
      expect(seen).toContainEqual(expect.objectContaining({ type: "agent:start", role: "triage", runId: run.id }));
      expect(seen).toContainEqual(expect.objectContaining({ type: "run:state", to: "needs_human", runId: run.id }));
      expect(fake.calls().map((c) => c.role)).toEqual(["triage"]);
    } finally {
      ctx.store.close();
    }
  }, 120_000);
});
