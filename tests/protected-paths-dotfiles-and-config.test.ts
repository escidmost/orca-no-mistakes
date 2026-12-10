import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "../scripts/config.ts";
import { GitShell } from "../scripts/orca-no-mistakes.ts";

test("protected_paths reject unsupported repository-relative pattern forms", () => {
  for (const pattern of ["./AGENTS.md", "/AGENTS.md", "generated/", "generated\\file"]) {
    assert.throws(
      () => parseConfig({ protected_paths: [pattern] }),
      /protected_paths must be repository-relative globs/,
    );
  }
  const patterns = ["AGENTS.md", "generated/**", "**/package-lock.json", ".github/**"];
  assert.deepEqual(parseConfig({ protected_paths: patterns }).protected_paths, patterns);
});

test("configured protection covers dot segments in both guardrail modes", async () => {
  const repo = await mkdtemp(path.join(tmpdir(), "orca-protected-dotfiles-"));
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "-b", "feature");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test User");
    git("config", "core.hooksPath", "/dev/null");
    git("commit", "--allow-empty", "-m", "base");
    const shell = new GitShell({ repo });
    for (const [file, pattern] of [
      ["generated/.env", "generated/**"],
      ["a/.b/c", "**/c"],
      [".github/x.yml", ".github/**"],
      [".github/x/package-lock.json", "**/package-lock.json"],
    ] as const) {
      const before = git("rev-parse", "HEAD");
      await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await writeFile(path.join(repo, file), "protected\n");
      git("add", "--force", "--", file);
      git("commit", "-m", `add ${file}`);
      const after = git("rev-parse", "HEAD");
      for (const mode of ["strict", "advisory"] as const) {
        await assert.rejects(
          shell.assertFixerChangesAllowed(repo, before, after, mode, [pattern]),
          (error: Error & { contentViolations?: string[] }) => {
            assert.ok(error.contentViolations?.includes(`fixer modified configured protected_paths: ${file}`));
            return true;
          },
        );
      }
      const verdict = await shell.assertFixerChangesAllowed(repo, before, after, "advisory", ["unrelated/**"]);
      assert.equal(verdict.changed, true);
      assert.ok(verdict.guardrailViolations.every((warning) => !warning.includes("configured protected_paths")));
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
