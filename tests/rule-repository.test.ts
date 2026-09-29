import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile, access, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RuleRepository, RuleRepositoryError } from "../apps/connector/src/rules/repository.js";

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

test("discovers all supported formats, including hidden and Chinese paths, but skips .git", async (t) => {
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
  const root = await temporaryRoot(t);
  const outside = await temporaryRoot(t);
  const insideFile = await write(root, "project/AGENTS.md", "Inside rule\n");
  const outsideFile = await write(outside, "AGENTS.md", "Outside rule\n");
  const probe = path.join(root, "project", "link-probe");
  try {
    await symlink(outsideFile, probe, "file");
    await rm(probe);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("symbolic links are unavailable");
      return;
    }
    else throw error;
  }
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

test("inspecting a missing sync target does not create its directory", async (t) => {
  const root = await temporaryRoot(t);
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);

  const snapshot = await repository.inspectSyncTarget(scan.root.id, "new/nested", "agents");

  assert.equal(snapshot.relativePath, "new/nested/AGENTS.md");
  assert.equal(snapshot.absolutePath, path.join(root, "new", "nested", "AGENTS.md"));
  assert.equal(snapshot.content, null);
  assert.equal(snapshot.contentVersion, null);
  await assert.rejects(access(path.join(root, "new")), { code: "ENOENT" });
});

test("inspecting an existing sync target reads its current content and version", async (t) => {
  const root = await temporaryRoot(t);
  const file = await write(root, "project/CLAUDE.md", "Current target\n");
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);

  const snapshot = await repository.inspectSyncTarget(scan.root.id, "project", "claude");

  assert.equal(snapshot.absolutePath, file);
  assert.equal(snapshot.relativePath, "project/CLAUDE.md");
  assert.equal(snapshot.content, "Current target\n");
  assert.equal(snapshot.contentVersion, createHash("sha256").update("Current target\n").digest("hex"));
});

test("sync target with null version is created exclusively and indexed", async (t) => {
  const root = await temporaryRoot(t);
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);

  const saved = await repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "nested/中文", format: "agents", content: "New target\n", expectedVersion: null,
  });

  assert.equal(saved.relativePath, "nested/中文/AGENTS.md");
  assert.equal(saved.content, "New target\n");
  assert.equal(await readFile(path.join(root, "nested", "中文", "AGENTS.md"), "utf8"), saved.content);
  assert.equal(repository.listRules({ rootId: scan.root.id })[0]?.id, saved.id);
});

test("sync target with matching version updates atomically and refreshes index", async (t) => {
  const root = await temporaryRoot(t);
  const file = await write(root, "project/AGENTS.md", "Old target\n");
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);
  const before = await repository.inspectSyncTarget(scan.root.id, "project", "agents");
  assert.ok(before.contentVersion);

  const saved = await repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Updated target\n", expectedVersion: before.contentVersion,
  });

  assert.equal(await readFile(file, "utf8"), "Updated target\n");
  assert.notEqual(saved.contentVersion, before.contentVersion);
  assert.equal(repository.listRules({ rootId: scan.root.id })[0]?.contentVersion, saved.contentVersion);
  assert.equal((await repository.getRule(saved.id)).content, "Updated target\n");
});

test("sync rejects an externally created, changed, or deleted target", async (t) => {
  const root = await temporaryRoot(t);
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);
  const target = path.join(root, "project", "AGENTS.md");

  await write(root, "project/AGENTS.md", "Created externally\n");
  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "New\n", expectedVersion: null,
  }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "CONFLICT");
  assert.equal(await readFile(target, "utf8"), "Created externally\n");

  const before = await repository.inspectSyncTarget(scan.root.id, "project", "agents");
  assert.ok(before.contentVersion);
  await writeFile(target, "Changed externally\n", "utf8");
  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "New\n", expectedVersion: before.contentVersion,
  }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "CONFLICT");
  assert.equal(await readFile(target, "utf8"), "Changed externally\n");

  await rm(target);
  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "New\n", expectedVersion: before.contentVersion,
  }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "CONFLICT");
  await assert.rejects(access(target), { code: "ENOENT" });
});

test("sync target rejects unregistered roots, unsafe paths, and invalid formats", async (t) => {
  const root = await temporaryRoot(t);
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);
  await assert.rejects(repository.inspectSyncTarget("not-registered", ".", "agents"), (error: unknown) =>
    error instanceof RuleRepositoryError && error.code === "NOT_FOUND");
  for (const directory of ["../outside", "C:\\outside", "bad//segment", "bad./segment", "CON/segment"]) {
    await assert.rejects(repository.inspectSyncTarget(scan.root.id, directory, "agents"), (error: unknown) =>
      error instanceof RuleRepositoryError && error.code === "PATH_OUTSIDE_ROOT");
    await assert.rejects(repository.writeSyncTarget({
      rootId: scan.root.id, relativeDirectory: directory, format: "agents", content: "Nope", expectedVersion: null,
    }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "PATH_OUTSIDE_ROOT");
  }
  await assert.rejects(repository.inspectSyncTarget(scan.root.id, ".", "invalid" as "agents"), (error: unknown) =>
    error instanceof RuleRepositoryError && error.code === "INVALID_REQUEST");
});

test("sync target rejects symbolic-link parents and files", async (t) => {
  const root = await temporaryRoot(t);
  const outside = await temporaryRoot(t);
  const outsideFile = await write(outside, "AGENTS.md", "Outside\n");
  try {
    await symlink(outside, path.join(root, "linked-parent"), "dir");
    await symlink(outsideFile, path.join(root, "AGENTS.md"), "file");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("symbolic links are unavailable"); return; }
    throw error;
  }
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);
  for (const directory of ["linked-parent", "."]) {
    await assert.rejects(repository.inspectSyncTarget(scan.root.id, directory, "agents"), (error: unknown) =>
      error instanceof RuleRepositoryError && error.code === "PATH_OUTSIDE_ROOT");
    await assert.rejects(repository.writeSyncTarget({
      rootId: scan.root.id, relativeDirectory: directory, format: "agents", content: "Nope", expectedVersion: null,
    }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "PATH_OUTSIDE_ROOT");
  }
  assert.equal(await readFile(outsideFile, "utf8"), "Outside\n");
});

test("oversized sync output and replacement failure retain the previous target", async (t) => {
  const root = await temporaryRoot(t);
  const file = await write(root, "project/AGENTS.md", "Original\n");
  let replacementAttempted = false;
  const repository = new RuleRepository({
    replaceSyncTargetForTests: async () => { replacementAttempted = true; throw new Error("replacement failed"); },
  });
  const scan = await repository.addRoot(root);
  const before = await repository.inspectSyncTarget(scan.root.id, "project", "agents");
  assert.ok(before.contentVersion);

  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "x".repeat(1024 * 1024 + 1), expectedVersion: before.contentVersion,
  }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "LIMIT_EXCEEDED");
  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Replacement\n", expectedVersion: before.contentVersion,
  }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "ROOT_UNAVAILABLE");
  assert.equal(replacementAttempted, true);
  assert.equal(await readFile(file, "utf8"), "Original\n");
  assert.deepEqual((await readdir(path.dirname(file))).sort(), ["AGENTS.md"]);
});

test("new sync target is published only after complete temporary content is written", async (t) => {
  const root = await temporaryRoot(t);
  let observedBeforePublish = false;
  const repository = new RuleRepository({
    beforeSyncPublishForTests: async (tempPath, targetPath) => {
      assert.equal(await readFile(tempPath, "utf8"), "Complete converted content\n");
      await assert.rejects(access(targetPath), { code: "ENOENT" });
      observedBeforePublish = true;
    },
  });
  const scan = await repository.addRoot(root);

  const saved = await repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Complete converted content\n", expectedVersion: null,
  });

  assert.equal(observedBeforePublish, true);
  assert.equal(await readFile(path.join(root, "project", "AGENTS.md"), "utf8"), saved.content);
  assert.deepEqual((await readdir(path.join(root, "project"))).sort(), ["AGENTS.md"]);
});

test("new sync target refuses a file created at the final publication boundary", async (t) => {
  const root = await temporaryRoot(t);
  let reachedFinalLink = false;
  const repository = new RuleRepository({
    beforeSyncLinkForTests: async (_tempPath, targetPath) => {
      reachedFinalLink = true;
      await writeFile(targetPath, "External winner\n", "utf8");
    },
  });
  const scan = await repository.addRoot(root);

  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Would overwrite\n", expectedVersion: null,
  }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "CONFLICT");
  assert.equal(reachedFinalLink, true);
  assert.equal(await readFile(path.join(root, "project", "AGENTS.md"), "utf8"), "External winner\n");
  assert.deepEqual((await readdir(path.join(root, "project"))).sort(), ["AGENTS.md"]);
});

test("successful publication remains successful and indexed when temporary cleanup fails", async (t) => {
  const root = await temporaryRoot(t);
  let cleanupAttempted = false;
  const repository = new RuleRepository({
    cleanupSyncTempForTests: async () => { cleanupAttempted = true; throw new Error("unlink failed"); },
  });
  const scan = await repository.addRoot(root);

  const saved = await repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Committed content\n", expectedVersion: null,
  });

  assert.equal(cleanupAttempted, true);
  assert.equal(await readFile(path.join(root, "project", "AGENTS.md"), "utf8"), saved.content);
  assert.equal(repository.listRules({ rootId: scan.root.id })[0]?.contentVersion, saved.contentVersion);
  const entries = await readdir(path.join(root, "project"));
  assert.equal(entries.length, 2);
  assert.ok(entries.some((entry) => entry.startsWith(".skillstudio-") && entry.endsWith(".tmp")));
});

test("unsupported hard-link publication fails closed with an actionable error", async (t) => {
  const root = await temporaryRoot(t);
  const repository = new RuleRepository({
    publishSyncTargetForTests: async () => { throw Object.assign(new Error("unsupported hard link"), { code: "ENOTSUP" }); },
  });
  const scan = await repository.addRoot(root);

  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Unpublished content\n", expectedVersion: null,
  }), (error: unknown) => error instanceof RuleRepositoryError
    && error.code === "UNSUPPORTED_FILESYSTEM"
    && error.message.includes("支持硬链接"));
  assert.deepEqual(await readdir(path.join(root, "project")), []);
});

test("sync detects an external edit just before replacing the target", async (t) => {
  const root = await temporaryRoot(t);
  const file = await write(root, "project/AGENTS.md", "Previewed\n");
  const repository = new RuleRepository({
    beforeSyncReplaceForTests: async () => { await writeFile(file, "New external content\n", "utf8"); },
  });
  const scan = await repository.addRoot(root);
  const before = await repository.inspectSyncTarget(scan.root.id, "project", "agents");
  assert.ok(before.contentVersion);

  await assert.rejects(repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Converted content\n", expectedVersion: before.contentVersion,
  }), (error: unknown) => error instanceof RuleRepositoryError && error.code === "CONFLICT");
  assert.equal(await readFile(file, "utf8"), "New external content\n");
  assert.deepEqual((await readdir(path.dirname(file))).sort(), ["AGENTS.md"]);
});

test("sync writes remain compatible with normal rule creation and editing", async (t) => {
  const root = await temporaryRoot(t);
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);
  const created = await repository.createRule({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Created in editor\n",
  });

  const synced = await repository.writeSyncTarget({
    rootId: scan.root.id, relativeDirectory: "project", format: "agents", content: "Synced content\n", expectedVersion: created.contentVersion,
  });
  const edited = await repository.updateRule(synced.id, { content: "Edited afterward\n", baseVersion: synced.contentVersion });

  assert.equal(created.id, synced.id);
  assert.equal(edited.id, synced.id);
  assert.equal((await repository.getRule(synced.id)).content, "Edited afterward\n");
  assert.equal(repository.listRules({ rootId: scan.root.id })[0]?.contentVersion, edited.contentVersion);
});
