import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CONTRACT_SCHEMA_VERSION } from "@skillstudio/contracts";
import { inspectRootSuggestions, resolveRootSuggestionPaths } from "../apps/connector/src/rules/root-suggestions.js";

test("test_resolves_default_and_override_host_roots", () => {
  const home = path.join(os.tmpdir(), "sample-home");
  const defaults = resolveRootSuggestionPaths(home, "  ");
  assert.deepEqual(defaults.map(({ id, host, path: rootPath, purpose }) => ({ id, host, path: rootPath, purpose })), [
    { id: "claude-config", host: "claude-code", path: path.join(home, ".claude"), purpose: "Claude Code user rules, rules, and skills" },
    { id: "codex-config", host: "codex", path: path.join(home, ".codex"), purpose: "Codex user AGENTS.md rules" },
    { id: "agent-skills", host: "codex", path: path.join(home, ".agents"), purpose: "Codex-discovered agent skills" },
    { id: "trae-user-rules", host: "trae", path: path.join(home, ".trae-cn", "user_rules"), purpose: "Trae user rules" },
    { id: "workbuddy-config", host: "workbuddy", path: path.join(home, ".codebuddy"), purpose: "WorkBuddy user rules, skills, and instructions" },
    { id: "deepseek-harness-config", host: "deepseek-harness", path: path.join(home, ".dsh"), purpose: "DeepSeek Harness user AGENTS.md rules and skills" },
  ]);

  const overridden = resolveRootSuggestionPaths(home, "  relative-config  ");
  assert.equal(overridden[0]?.path, path.resolve("relative-config"));
  assert.equal(overridden[1]?.path, path.join(home, ".codex"));
  assert.equal(overridden[2]?.path, path.join(home, ".agents"));
  assert.equal(overridden[3]?.path, path.join(home, ".trae-cn", "user_rules"));
});

test("test_marks_only_real_directories_available", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "root-suggestions-"));
  try {
    const realDirectory = path.join(temp, "directory");
    const link = path.join(temp, "directory-link");
    const file = path.join(temp, "file");
    await mkdir(realDirectory);
    await symlink(realDirectory, link, "junction");
    await writeFile(file, "file");
    const candidates = [realDirectory, link, file, path.join(temp, "missing")].map((rootPath, index) => ({
      id: (["claude-config", "codex-config", "agent-skills", "trae-user-rules"] as const)[index]!,
      host: index === 0 ? "claude-code" as const : index === 3 ? "trae" as const : "codex" as const,
      path: rootPath,
      purpose: "test",
    }));
    const inspected = await inspectRootSuggestions(candidates);
    assert.deepEqual(inspected.map((candidate) => candidate.available), [true, false, false, false]);
    assert.ok(inspected.every((candidate) => candidate.schemaVersion === CONTRACT_SCHEMA_VERSION));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("test_candidate_inspection_does_not_enumerate_roots", async () => {
  const candidates = resolveRootSuggestionPaths("/home/example");
  const inspectedPaths: string[] = [];
  const inspected = await inspectRootSuggestions(candidates, async (candidatePath) => {
    inspectedPaths.push(candidatePath);
    return candidatePath.endsWith(".codex");
  });
  assert.deepEqual(inspectedPaths, candidates.map(({ path: candidatePath }) => candidatePath));
  assert.deepEqual(inspected.map(({ available }) => available), [false, true, false, false, false, false]);
});
