import { factoryConfigSchema } from "@factory/shared";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../util/exec.js";
import { changeSummary, hardRuleHits, isManifest } from "./hard-rules.js";

describe("hard rules on dependencies", () => {
  it("reads only the manifests among the changed files, since only they can declare dependencies", () => {
    const reads: string[] = [];
    const hits = hardRuleHits({
      files: [
        { path: "src/app.ts", status: "M" },
        { path: "docs/guide.md", status: "A" },
        { path: "packages/web/package.json", status: "M" },
      ],
      config: factoryConfigSchema.parse({ version: 1 }),
      read: (rev, path) => {
        reads.push(`${rev}:${path}`);
        return rev === "head" ? '{"dependencies":{"left-pad":"1.0.0"}}' : '{"dependencies":{}}';
      },
      scope: "",
    });

    expect(reads).toEqual(["head:packages/web/package.json", "base:packages/web/package.json"]);
    expect(hits).toContain("new dependency in packages/web/package.json: left-pad");
  });

  it("knows every manifest kind it reads dependencies from", () => {
    for (const path of ["package.json", "a/App.csproj", "Directory.Packages.props", "packages.config", "requirements-dev.txt", "constraints.txt", "pyproject.toml", "Pipfile", "go.mod"]) {
      expect(isManifest(path), path).toBe(true);
    }
    for (const path of ["src/index.ts", "README.md", "package-lock.json", "go.sum", "requirements.md"]) {
      expect(isManifest(path), path).toBe(false);
    }
  });
});

describe("changeSummary", () => {
  it("lists the commits one per line and the files changed, with git's diff programs off", () => {
    const calls: string[][] = [];
    const run: CommandRunner = (_cmd, args) => {
      calls.push(args);
      if (args.includes("log")) return { code: 0, stdout: "abc1234 feat: broken\n", stderr: "" };
      return { code: 0, stdout: " feature.txt | 1 +\n 1 file changed, 1 insertion(+)\n", stderr: "" };
    };

    const summary = changeSummary("/repo", "base", "head", run);

    expect(summary).toContain("abc1234 feat: broken");
    expect(summary).toContain("feature.txt | 1 +");
    expect(calls.map((a) => a.slice(a.indexOf("core.pager=cat") + 1))).toEqual([
      ["log", "--no-color", "--no-decorate", "--oneline", "base..head"],
      ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--stat", "base...head"],
    ]);
    for (const args of calls) expect(args).toEqual(expect.arrayContaining(["--no-replace-objects", "diff.external="]));
  });

  it("says so when the branch has no commits of its own yet", () => {
    const run: CommandRunner = () => ({ code: 0, stdout: "", stderr: "" });
    expect(changeSummary("/repo", "base", "head", run).match(/\(none\)/g)).toHaveLength(2);
  });

  it("throws when git fails, so the caller can say the commits could not be listed", () => {
    const run: CommandRunner = () => ({ code: 128, stdout: "", stderr: "bad revision" });
    expect(() => changeSummary("/repo", "base", "head", run)).toThrow(/git log failed: bad revision/);
  });
});
