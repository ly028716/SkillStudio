import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RuleRepository, RuleRepositoryError, supportsAtomicNoFollow } from "../apps/connector/src/rules/repository.js";

async function temporaryRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "skillstudio-rules-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  return root;
}

async function write(root: string, relativePath: string, content: string): Promise<string> {
  const target = path.join(root, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  return target;
}

function skipWithoutAtomicNoFollow(t: test.TestContext): boolean {
  if (supportsAtomicNoFollow) return false;
  t.skip("this platform cannot atomically open a file without following links");
  return true;
}

test("discovers all supported formats, including hidden and Chinese paths, but skips .git", async (t) => {
  if (skipWithoutAtomicNoFollow(t)) return;
  const root = await temporaryRoot(t);
  await write(root, "project-a/AGENTS.md", "Coordinate the agents.\n");
  await write(root, "project-a/CLAUDE.md", "Claude instructions.\n");
  await write(root, "skills/example/SKILL.md", "---\nname: Example\ndescription: Find examples.\n---\nBody\n");
  await write(root, ".agents/skills/hidden/SKILL.md", "# Hidden but supported\n");
  await write(root, "中文 空间/AGENTS.md", "中文规则摘要\n");
  await write(root, ".git/private/AGENTS.md", "Must not appear.\n");

  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);

  assert.deepEqual(
    scan.rules.map((rule) => rule.relativePath).sort(),
    [".agents/skills/hidden/SKILL.md", "project-a/AGENTS.md", "project-a/CLAUDE.md", "skills/example/SKILL.md", "中文 空间/AGENTS.md"].sort(),
  );
  assert.ok(scan.rules.every((rule) => !rule.relativePath.startsWith(".git")));
  assert.equal(scan.rules.find((rule) => rule.relativePath === "skills/example/SKILL.md")?.title, "Example");
});

test("uses stable path-derived IDs and retains same-name files in separate directories", async (t) => {
  if (skipWithoutAtomicNoFollow(t)) return;
  const root = await temporaryRoot(t);
  await write(root, "first/AGENTS.md", "First guidance\n");
  await write(root, "second/AGENTS.md", "Second guidance\n");
  const repository = new RuleRepository();
  const firstScan = await repository.addRoot(root);
  const expectedId = createHash("sha256")
    .update(`${firstScan.root.path}first/AGENTS.md`)
    .digest("hex");

  assert.equal(firstScan.rules.length, 2);
  assert.equal(firstScan.rules.find((rule) => rule.relativePath === "first/AGENTS.md")?.id, expectedId);
  assert.notEqual(firstScan.rules[0]?.id, firstScan.rules[1]?.id);

  const secondScan = await repository.scan(firstScan.root.id);
  assert.deepEqual(
    secondScan.rules.map((rule) => [rule.relativePath, rule.id]).sort(),
    firstScan.rules.map((rule) => [rule.relativePath, rule.id]).sort(),
  );
});

test("skips symbolic links during scanning", async (t) => {
  if (skipWithoutAtomicNoFollow(t)) return;
  const root = await temporaryRoot(t);
  const outside = await temporaryRoot(t);
  await write(root, "real/AGENTS.md", "Real rule\n");
  const linkedFile = await write(outside, "AGENTS.md", "Outside rule\n");
  try {
    await mkdir(path.join(root, "linked"), { recursive: true });
    await symlink(linkedFile, path.join(root, "linked", "AGENTS.md"), "file");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("symbolic links are unavailable");
      return;
    }
    else throw error;
  }

  const scan = await new RuleRepository().addRoot(root);
  assert.equal(scan.rules.length, 1);
  assert.equal(scan.rules[0]?.relativePath, "real/AGENTS.md");
});

test("rejects a root-external symlink swapped in after validation and before secure open", async (t) => {
  if (skipWithoutAtomicNoFollow(t)) return;
  const root = await temporaryRoot(t);
  const outside = await temporaryRoot(t);
  const insideFile = await write(root, "project/AGENTS.md", "Inside rule\n");
  const outsideFile = await write(outside, "AGENTS.md", "Outside rule\n");
  let replaceAtSecureOpen = false;
  let replacementComplete = false;
  const repository = new RuleRepository({
    beforeSecureOpenForTests: async (filePath) => {
      if (!replaceAtSecureOpen || replacementComplete || filePath !== insideFile) return;
      await rm(insideFile);
      await symlink(outsideFile, insideFile, "file");
      replacementComplete = true;
    },
  });
  const scan = await repository.addRoot(root);
  const id = scan.rules[0]?.id;
  assert.ok(id);
  replaceAtSecureOpen = true;

  await assert.rejects(repository.getRule(id), (error: unknown) =>
    error instanceof RuleRepositoryError && error.code === "PATH_OUTSIDE_ROOT",
  );
  assert.equal(replacementComplete, true);
});

test("reads fresh content and version after an external file change", async (t) => {
  if (skipWithoutAtomicNoFollow(t)) return;
  const root = await temporaryRoot(t);
  const file = await write(root, "project/CLAUDE.md", "Original content\n");
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);
  const id = scan.rules[0]?.id;
  assert.ok(id);
  const original = await repository.getRule(id);

  await writeFile(file, "Updated content\n", "utf8");
  const updated = await repository.getRule(id);

  assert.equal(updated.content, "Updated content\n");
  assert.notEqual(updated.contentVersion, original.contentVersion);
  assert.equal(updated.summary, "Updated content");
});

test("searches title, summary, and relative path without exposing content", async (t) => {
  if (skipWithoutAtomicNoFollow(t)) return;
  const root = await temporaryRoot(t);
  await write(root, "title/SKILL.md", "---\nname: Review playbook\ndescription: Keep changes narrow.\n---\nsecret title needle\n");
  await write(root, "summary/AGENTS.md", "Summary needle\nOther content\n");
  await write(root, "path-needle/CLAUDE.md", "Ordinary instruction\n");
  const repository = new RuleRepository();
  await repository.addRoot(root);

  assert.deepEqual(repository.listRules({ query: "review playbook" }).map((rule) => rule.relativePath), ["title/SKILL.md"]);
  assert.deepEqual(repository.listRules({ query: "summary needle" }).map((rule) => rule.relativePath), ["summary/AGENTS.md"]);
  assert.deepEqual(repository.listRules({ query: "path-needle" }).map((rule) => rule.relativePath), ["path-needle/CLAUDE.md"]);
  assert.deepEqual(repository.listRules({ query: "secret title needle" }), []);
  assert.ok(repository.listRules({}) .every((rule) => !("content" in rule)));
});

test("rejects discovery instead of following files when atomic no-follow is unavailable", async (t) => {
  if (supportsAtomicNoFollow) {
    t.skip("this assertion is specific to platforms without atomic no-follow");
    return;
  }
  const root = await temporaryRoot(t);
  await write(root, "project/AGENTS.md", "Never read on an unsafe platform\n");

  const scan = await new RuleRepository().addRoot(root);

  assert.deepEqual(scan.rules, []);
  assert.ok(scan.issues.some((item) => item.code === "UNREADABLE_FILE"));
});
