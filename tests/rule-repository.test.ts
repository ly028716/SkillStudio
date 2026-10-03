import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile, access, readFile, readdir, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RuleRepository, RuleRepositoryError } from "../apps/connector/src/rules/repository.js";

test("initial registration rejects unreadable root entries and permits retry", async (t) => {
  for (const profile of ["project", "claude-user", "codex-user", "agent-skills-user"] as const) {
    const root = await temporaryRoot(t);
    let failRead = true;
    const repository = new RuleRepository({ beforeReadDirectoryForTests: () => {
      if (failRead) throw new Error("injected root readdir failure");
    } });
    await assert.rejects(repository.addRoot(root, profile),
      (error: unknown) => error instanceof RuleRepositoryError && error.code === "ROOT_UNAVAILABLE");
    assert.deepEqual(repository.listRoots(), []);
    assert.deepEqual(repository.listRules(), []);
    failRead = false;
    const scan = await repository.addRoot(root, profile);
    assert.deepEqual(scan.issues, []);
    assert.equal(repository.listRoots().length, 1);
  }
});

test("initial registration retains descendant directory and file scan warnings", async (t) => {
  const root = await temporaryRoot(t);
  await write(root, "AGENTS.md", "# Readable rule");
  await write(root, "rules/security.md", "# In unreadable directory");
  const unreadableFile = await write(root, "CLAUDE.md", "# Unreadable file");
  const repository = new RuleRepository({
    beforeReadDirectoryForTests: (directory) => {
      if (path.basename(directory) === "rules") throw new Error("injected descendant readdir failure");
    },
    beforeSecureOpenForTests: (file) => {
      if (file === unreadableFile) throw new Error("injected file read failure");
    },
  });
  const scan = await repository.addRoot(root, "claude-user");
  assert.deepEqual(scan.issues.map(({ code, relativePath }) => ({ code, relativePath })).sort((a, b) => a.code.localeCompare(b.code)), [
    { code: "UNREADABLE_DIRECTORY", relativePath: "rules" },
    { code: "UNREADABLE_FILE", relativePath: "CLAUDE.md" },
  ]);
  assert.equal(repository.listRoots().length, 1);
});

test("later scans retain root unreadability as a scan issue", async (t) => {
  const root = await temporaryRoot(t);
  let failRead = false;
  const repository = new RuleRepository({ beforeReadDirectoryForTests: () => {
    if (failRead) throw new Error("injected later readdir failure");
  } });
  const initial = await repository.addRoot(root);
  failRead = true;
  const scan = await repository.scan(initial.root.id);
  assert.deepEqual(scan.issues.map(({ code, relativePath }) => ({ code, relativePath })), [
    { code: "UNREADABLE_DIRECTORY", relativePath: "." },
  ]);
  assert.equal(repository.listRoots().length, 1);
});

test("test_scans_only_paths_allowed_by_each_root_profile", async (t) => {
  const expected = {
    project: ["AGENTS.md", "CLAUDE.md", ".claude/rules/security.MD", ".claude/rules/SKILL.md", "rules/AGENTS.md", "skills/team/SKILL.md", "other/AGENTS.md", "other/SKILL.md", "rules/nested/SKILL.md"],
    "claude-user": ["CLAUDE.md", "rules/security.md", "rules/AGENTS.md", "skills/team/SKILL.md"],
    "codex-user": ["AGENTS.md"],
    "agent-skills-user": ["skills/team/SKILL.md"],
  };
  for (const profile of ["project", "claude-user", "codex-user", "agent-skills-user"] as const) {
    const root = await temporaryRoot(t);
    for (const relativePath of ["AGENTS.md", "CLAUDE.md", ".claude/rules/security.MD", ".claude/rules/SKILL.md", "rules/security.md", "rules/AGENTS.md", "skills/team/SKILL.md", "other/AGENTS.md", "other/SKILL.md", "docs/security.md", ".claude/other.md", "rules/nested/security.md", "rules/nested/SKILL.md"]) {
      await write(root, relativePath, "# Rule\n");
    }
    // Visiting either unrelated subtree would produce a MAX_DEPTH issue.
    if (profile !== "project") {
      await mkdir(path.join(root, "other", ...Array.from({ length: 35 }, () => "deep")), { recursive: true });
      await mkdir(path.join(root, "rules/nested", ...Array.from({ length: 35 }, () => "deep")), { recursive: true });
    }
    const scan = await new RuleRepository().addRoot(root, profile);
    assert.deepEqual(scan.rules.map((rule) => rule.relativePath).sort(), expected[profile].sort());
    assert.deepEqual(scan.issues, []);
    assert.equal("discoveryProfile" in scan.root, false);
  }
});

test("scans domestic tool project and user profiles only at their documented paths", async (t) => {
  const project = await temporaryRoot(t);
  const files = [
    ".trae/rules/direct.md",
    ".trae/rules/a/b/c/depth-three.md",
    ".trae/rules/a/b/c/d/too-deep.md",
    ".trae/elsewhere/outside.md",
    ".codebuddy/rules/security.md",
    ".codebuddy/rules/team/security.md",
    ".codebuddy/skills/team/SKILL.md",
    ".codebuddy/CODEBUDDY.md",
    ".codebuddy/CODEBUDDY.local.md",
    "CODEBUDDY.md",
    "CODEBUDDY.local.md",
    ".qoder/rules/one.md",
    ".qoder/rules/nested/two.md",
    ".dsh/skills/team/SKILL.md",
    "AGENTS.md",
  ];
  for (const file of files) await write(project, file, "# Rule\n");
  const visitedDirectories: string[] = [];
  const projectRules = await new RuleRepository({ beforeReadDirectoryForTests: (directory) => { visitedDirectories.push(directory); } }).addRoot(project);
  assert.deepEqual(projectRules.rules.map((rule) => rule.relativePath).sort(), [
    ".codebuddy/CODEBUDDY.md", ".codebuddy/rules/security.md", ".codebuddy/rules/team/security.md",
    ".codebuddy/skills/team/SKILL.md", ".dsh/skills/team/SKILL.md", ".qoder/rules/one.md",
    ".trae/rules/a/b/c/depth-three.md", ".trae/rules/direct.md", "AGENTS.md", "CODEBUDDY.md",
  ].sort());
  assert.ok(projectRules.rules.filter((rule) => rule.relativePath.includes(".trae/") || rule.relativePath.includes(".codebuddy/rules/")
    || rule.relativePath.includes(".qoder/") || rule.relativePath.includes("CODEBUDDY")).every((rule) => rule.format === "tool-rule"));
  assert.ok(!visitedDirectories.some((directory) => directory.endsWith(path.join(".trae", "rules", "a", "b", "c", "d"))));

  const profileFixtures = {
    "trae-user": {
      expected: ["AGENTS.md", "direct.md"],
      paths: ["direct.md", "nested/not-direct.md", "AGENTS.md"],
    },
    "workbuddy-user": {
      expected: ["CODEBUDDY.md", "rules/team/security.md", "skills/team/SKILL.md", "AGENTS.md"],
      paths: ["CODEBUDDY.md", "CODEBUDDY.local.md", "rules/team/security.md", "outside.md", "skills/team/SKILL.md", "AGENTS.md", "nested/AGENTS.md"],
    },
    "deepseek-harness-user": {
      expected: ["AGENTS.md", "skills/team/SKILL.md"],
      paths: ["AGENTS.md", "skills/team/SKILL.md", "CODEBUDDY.md", "other/SKILL.md", "nested/AGENTS.md"],
    },
  } as const;
  for (const [profile, fixture] of Object.entries(profileFixtures)) {
    const root = await temporaryRoot(t);
    for (const file of fixture.paths) await write(root, file, "# User rule\n");
    const scan = await new RuleRepository().addRoot(root, profile as keyof typeof profileFixtures);
    assert.deepEqual(scan.rules.map((rule) => rule.relativePath).sort(), [...fixture.expected].sort(), profile);
  }
});

test("authorized native tool rules can be read and edited without implying host load verification", async (t) => {
  const root = await temporaryRoot(t);
  const file = await write(root, ".codebuddy/rules/review.md", "# Original instruction\n");
  const repository = new RuleRepository();
  const scan = await repository.addRoot(root);
  const summary = scan.rules.find(({ relativePath }) => relativePath === ".codebuddy/rules/review.md");
  assert.ok(summary);
  assert.equal(summary.format, "tool-rule");
  assert.equal(summary.toolStatus, "known_path");
  const detail = await repository.getRule(summary.id);
  assert.equal(detail.content, "# Original instruction\n");
  const updated = await repository.updateRule(summary.id, { content: "# Updated instruction\n", baseVersion: detail.contentVersion });
  assert.equal(updated.format, "tool-rule");
  assert.equal(await readFile(file, "utf8"), "# Updated instruction\n");
  await assert.rejects(repository.createRule({ rootId: scan.root.id, relativeDirectory: ".codebuddy/rules", format: "tool-rule", content: "new" }),
    (error: unknown) => error instanceof RuleRepositoryError && error.code === "INVALID_REQUEST");
});

test("test_custom_claude_rule_detail_and_update_revalidate_location", async (t) => {
  for (const profile of ["project", "claude-user"] as const) {
    const root = await temporaryRoot(t);
    const relativePath = profile === "project" ? ".claude/rules/安全 策略.MD" : "rules/安全 策略.MD";
    const filePath = await write(root, relativePath, "# Security guidance\n");
    let contentReads = 0;
    const repository = new RuleRepository({ beforeSecureOpenForTests: () => { contentReads += 1; } });
    const scan = await repository.addRoot(root, profile);
    const rule = scan.rules[0]!;
    assert.equal(rule.fileName, "安全 策略.MD");
    assert.equal(rule.format, "claude");
    const detail = await repository.getRule(rule.id);
    const updated = await repository.updateRule(rule.id, { content: "# Updated security\n", baseVersion: detail.contentVersion });
    assert.equal(updated.fileName, "安全 策略.MD");
    assert.equal(await readFile(filePath, "utf8"), updated.content);
    await assert.rejects(repository.updateRule(rule.id, { content: "stale write", baseVersion: detail.contentVersion }),
      (error: unknown) => error instanceof RuleRepositoryError && error.code === "CONFLICT");
    const movedPath = path.join(root, "安全 策略.MD");
    await rename(filePath, movedPath);
    const readsBefore = contentReads;
    await assert.rejects(repository.getRule(rule.id), (error: unknown) => error instanceof RuleRepositoryError && error.code === "NOT_FOUND");
    await assert.rejects(repository.updateRule(rule.id, { content: "forbidden write", baseVersion: updated.contentVersion }),
      (error: unknown) => error instanceof RuleRepositoryError && error.code === "NOT_FOUND");
    assert.equal(contentReads, readsBefore);
    assert.equal(await readFile(movedPath, "utf8"), updated.content);
    assert.deepEqual((await repository.scan(scan.root.id)).rules, []);
  }
});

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

test("fixed-name create and sync reject Claude rules format mismatches before mutation", async (t) => {
  for (const profile of ["project", "claude-user"] as const) {
    for (const format of ["skill", "agents"] as const) {
      const root = await temporaryRoot(t);
      const repository = new RuleRepository();
      const scan = await repository.addRoot(root, profile);
      const relativeDirectory = profile === "project" ? ".claude/rules" : "rules";
      const request = { rootId: scan.root.id, relativeDirectory, format, content: "Unsupported target\n" };
      const invalid = (error: unknown) => error instanceof RuleRepositoryError && error.code === "INVALID_REQUEST";
      await assert.rejects(repository.createRule(request), invalid);
      await assert.rejects(repository.writeSyncTarget({ ...request, expectedVersion: null }), invalid);
      await assert.rejects(repository.inspectSyncTarget(scan.root.id, relativeDirectory, format), invalid);
      assert.deepEqual(await readdir(root), []);
      assert.deepEqual(repository.listRules(), []);

      const fileName = format === "skill" ? "SKILL.md" : "AGENTS.md";
      const existingPath = await write(root, `${relativeDirectory}/${fileName}`, "Existing Claude guidance\n");
      const existingScan = await repository.scan(scan.root.id);
      assert.equal(existingScan.rules[0]?.format, "claude");
      await assert.rejects(repository.writeSyncTarget({ ...request, expectedVersion: existingScan.rules[0]!.contentVersion }), invalid);
      assert.equal(await readFile(existingPath, "utf8"), "Existing Claude guidance\n");
      assert.deepEqual(repository.listRules(), existingScan.rules);
    }
  }
});

test("fixed-name create and sync reject locations excluded by user profiles before mutation", async (t) => {
  const targets = [
    { profile: "claude-user", format: "claude", relativeDirectory: "other/nested" },
    { profile: "codex-user", format: "agents", relativeDirectory: "other/nested" },
    { profile: "agent-skills-user", format: "skill", relativeDirectory: "other/nested" },
    { profile: "claude-user", format: "agents", relativeDirectory: "." },
    { profile: "codex-user", format: "claude", relativeDirectory: "." },
    { profile: "agent-skills-user", format: "skill", relativeDirectory: "." },
  ] as const;
  for (const { profile, format, relativeDirectory } of targets) {
    const root = await temporaryRoot(t);
    const repository = new RuleRepository();
    const scan = await repository.addRoot(root, profile);
    const request = { rootId: scan.root.id, relativeDirectory, format, content: "Excluded target\n" };
    const invalid = (error: unknown) => error instanceof RuleRepositoryError && error.code === "INVALID_REQUEST";
    await assert.rejects(repository.createRule(request), invalid);
    await assert.rejects(repository.writeSyncTarget({ ...request, expectedVersion: null }), invalid);
    await assert.rejects(repository.inspectSyncTarget(scan.root.id, relativeDirectory, format), invalid);
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(repository.listRules(), []);
  }
});

test("supported fixed-name writes remain readable editable and discoverable in every root profile", async (t) => {
  const targets = [
    { profile: "project", format: "agents", relativeDirectory: "project" },
    { profile: "project", format: "claude", relativeDirectory: ".claude/rules" },
    { profile: "claude-user", format: "claude", relativeDirectory: "." },
    { profile: "claude-user", format: "claude", relativeDirectory: "rules" },
    { profile: "claude-user", format: "skill", relativeDirectory: "skills/example" },
    { profile: "codex-user", format: "agents", relativeDirectory: "." },
    { profile: "agent-skills-user", format: "skill", relativeDirectory: "skills/example" },
  ] as const;
  for (const { profile, format, relativeDirectory } of targets) {
    const root = await temporaryRoot(t);
    const repository = new RuleRepository();
    const scan = await repository.addRoot(root, profile);
    const request = { rootId: scan.root.id, relativeDirectory, format, content: "Created\n" };
    const created = await repository.createRule(request);
    assert.equal((await repository.getRule(created.id)).format, format);
    const updated = await repository.updateRule(created.id, { content: "Edited\n", baseVersion: created.contentVersion });
    const synced = await repository.writeSyncTarget({ ...request, content: "Synced\n", expectedVersion: updated.contentVersion });
    assert.equal((await repository.getRule(synced.id)).content, "Synced\n");
    assert.deepEqual((await repository.scan(scan.root.id)).rules, repository.listRules());
    assert.equal(repository.listRules()[0]?.format, format);
    assert.equal(repository.listRules()[0]?.id, created.id);
  }
});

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

test("addRoot removes only its own provisional registration when initial scanning fails", async (t) => {
  const existing = await temporaryRoot(t);
  const failing = await temporaryRoot(t);
  class FailingScanRepository extends RuleRepository {
    failNextScan = false;
    override async scan(rootId: string) {
      const scan = await super.scan(rootId);
      if (this.failNextScan) {
        this.failNextScan = false;
        throw new Error("initial scan failed");
      }
      return scan;
    }
  }
  const repository = new FailingScanRepository();
  const registered = await repository.addRoot(existing);
  repository.failNextScan = true;
  await assert.rejects(repository.addRoot(failing, "claude-user"), /initial scan failed/);
  assert.deepEqual(repository.listRoots(), [registered.root]);
  assert.equal((await repository.addRoot(failing, "claude-user")).root.path, failing);
});

test("user root registration rejects symlink replacement after the first leaf lstat", async (t) => {
  for (const profile of ["claude-user", "codex-user", "agent-skills-user"] as const) {
    const root = await temporaryRoot(t);
    const target = await temporaryRoot(t);
    await write(target, "AGENTS.md", "private target rule");
    let replaced = false;
    let reads = 0;
    const repository = new RuleRepository({
      afterRootLstatForTests: async (inputPath) => {
        assert.equal(inputPath, root);
        replaced = true;
        await rename(root, `${root}-original`);
        t.after(() => rm(`${root}-original`, { recursive: true, force: true }));
        await symlink(target, root, "junction");
      },
      beforeSecureOpenForTests: () => { reads += 1; },
    });
    await assert.rejects(repository.addRoot(root, profile), (error: unknown) => error instanceof RuleRepositoryError && error.code === "ROOT_UNAVAILABLE");
    assert.equal(replaced, true);
    assert.equal(reads, 0);
    assert.deepEqual(repository.listRoots(), []);
    assert.deepEqual(repository.listRules(), []);
  }
});

test("user root registration rejects a changed real-directory identity", async (t) => {
  const root = await temporaryRoot(t);
  const repository = new RuleRepository({
    afterRootLstatForTests: async () => {
      await rename(root, `${root}-original`);
      t.after(() => rm(`${root}-original`, { recursive: true, force: true }));
      await mkdir(root);
    },
  });
  await assert.rejects(repository.addRoot(root, "claude-user"), (error: unknown) => error instanceof RuleRepositoryError && error.code === "ROOT_UNAVAILABLE");
  assert.deepEqual(repository.listRoots(), []);
});

test("manual project root registration retains canonical symlink compatibility", async (t) => {
  const parent = await temporaryRoot(t);
  const target = await temporaryRoot(t);
  await write(target, "AGENTS.md", "# Project rule");
  const alias = path.join(parent, "alias");
  await symlink(target, alias, "junction");
  const repository = new RuleRepository();
  const scan = await repository.addRoot(alias);
  assert.equal(scan.root.path, target);
  assert.equal(scan.rules.length, 1);
});

test("reattaching an existing root requires the canonical path, not a symlink alias", async (t) => {
  const parent = await temporaryRoot(t);
  const target = await temporaryRoot(t);
  const alias = path.join(parent, "alias");
  await symlink(target, alias, "junction");
  const original = new RuleRepository();
  const registered = await original.addRoot(target);
  const restored = new RuleRepository();
  const grants = original.exportRootGrants();
  await restored.restoreRoots(grants);

  await assert.rejects(restored.reattachRoot(alias), (error: unknown) =>
    error instanceof RuleRepositoryError && error.code === "ROOT_UNAVAILABLE");
  assert.equal((await restored.reattachRoot(target))?.root.id, registered.root.id);
  assert.equal((await restored.reattachRoot(`${target}${path.sep}`))?.root.id, registered.root.id);
});
