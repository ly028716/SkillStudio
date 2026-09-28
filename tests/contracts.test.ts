import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTRACT_SCHEMA_VERSION,
  createEnvelope,
  type FactStatus,
  type RuleDetail,
  type RuleScanResult,
} from "@skillstudio/contracts";

test("exports the M0 contract schema version", () => {
  assert.equal(CONTRACT_SCHEMA_VERSION, "2026-09-10");
});

test("creates a versioned API envelope", () => {
  const factStatus = "ready" satisfies FactStatus;
  assert.equal(factStatus, "ready");

  assert.deepEqual(createEnvelope("req-1", { status: "ok" }), {
    schemaVersion: "2026-09-10",
    requestId: "req-1",
    data: { status: "ok" },
  });
});

test("models summaries separately from rule content details", () => {
  // tsx only executes runtime assertions; `npm run typecheck` validates exported DTOs.
  const detail: RuleDetail = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    id: "rule-1",
    rootId: "root-1",
    relativePath: ".codex/SKILL.md",
    fileName: "SKILL.md",
    format: "skill",
    title: "Workspace skill",
    summary: "Instructions for this workspace.",
    contentVersion: "sha256:abc123",
    toolStatus: "known_path",
    content: "# Workspace skill",
  };

  const detailRules: RuleScanResult["rules"] = [
    // @ts-expect-error RuleDetail must not be used in RuleScanResult.rules
    detail,
  ];

  const scan: RuleScanResult = {
    root: {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "root-1",
      path: "C:/workspace",
    },
    rules: [
      {
        schemaVersion: detail.schemaVersion,
        id: detail.id,
        rootId: detail.rootId,
        relativePath: detail.relativePath,
        fileName: detail.fileName,
        format: detail.format,
        title: detail.title,
        summary: detail.summary,
        contentVersion: detail.contentVersion,
        toolStatus: detail.toolStatus,
      },
    ],
    issues: [
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        code: "UNREADABLE_FILE",
        message: "The file could not be read.",
        relativePath: "unreadable/AGENTS.md",
      },
    ],
  };

  const rule = scan.rules[0];
  const issue = scan.issues[0];

  assert.ok(rule);
  assert.ok(issue);
  assert.equal(rule.contentVersion, "sha256:abc123");
  assert.equal(scan.root.schemaVersion, CONTRACT_SCHEMA_VERSION);
  assert.equal(issue.schemaVersion, CONTRACT_SCHEMA_VERSION);
  assert.equal("content" in rule, false);
  assert.equal(detail.content, "# Workspace skill");
});
