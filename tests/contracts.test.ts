import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTRACT_SCHEMA_VERSION,
  createEnvelope,
  type FactStatus,
  type CreateSyncPreviewRequest,
  type SyncPreview,
  type SyncRecord,
  type ConversionWarning,
  type RuleDetail,
  type RuleScanResult,
  type RootSuggestionId,
  type RuleRootSuggestion,
  type CreateRuleRequest,
  type WritableRuleFormat,
} from "@skillstudio/contracts";

test("write contracts limit client-authored formats to supported standard Markdown targets", () => {
  const format: WritableRuleFormat = "agents";
  const request: CreateRuleRequest = { rootId: "root-1", relativeDirectory: ".", format, content: "# Instructions" };
  // @ts-expect-error Native host files are discoverable/editable, not creatable through fixed-name writes.
  const unsafeCreate: CreateRuleRequest = { ...request, format: "tool-rule" };
  // @ts-expect-error Native host files are not conversion targets.
  const unsafeTarget: CreateSyncPreviewRequest["targetFormat"] = "tool-rule";
  assert.equal(request.format, "agents");
  assert.equal(unsafeCreate.format, "tool-rule");
  assert.equal(unsafeTarget, "tool-rule");
});

test("models sync previews and metadata-only records", () => {
  const request: CreateSyncPreviewRequest = {
    sourceRuleId: "source-1", sourceVersion: "sha256:source", targetRootId: "root-2",
    targetDirectory: "rules", targetFormat: "skill",
    skillMetadata: { name: "Review", description: "Review changes" },
  };
  const warning: ConversionWarning = { kind: "unmapped_field", field: "license", message: "Unmapped license" };
  const preview: SyncPreview = {
    schemaVersion: CONTRACT_SCHEMA_VERSION, previewId: "preview-1", expiresAt: "2026-09-29T00:05:00Z",
    source: { id: request.sourceRuleId, rootId: "root-1", path: "AGENTS.md", format: "agents", version: request.sourceVersion, title: "Source" },
    target: { rootId: request.targetRootId, directory: request.targetDirectory, relativePath: "rules/SKILL.md", absolutePath: "C:/rules/SKILL.md", format: "skill", state: "missing", contentVersion: null, currentContent: null },
    content: "converted", warnings: [warning], canConfirm: true,
  };
  const record: SyncRecord = {
    id: "record-1", time: "2026-09-29T00:00:00Z", source: preview.source,
    target: { rootId: preview.target.rootId, relativePath: preview.target.relativePath, format: preview.target.format },
    status: "created",
  };
  assert.equal(preview.target.state, "missing");
  assert.equal(record.status, "created");
  assert.equal("content" in record, false);
});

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

test("models only the supported standard root suggestions", () => {
  const suggestionId = "claude-config" satisfies RootSuggestionId;
  const suggestion: RuleRootSuggestion = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    id: suggestionId,
    host: "claude-code",
    path: "C:/Users/example/.claude",
    purpose: "Claude Code user rules",
    available: false,
  };
  // @ts-expect-error unknown candidate IDs are not part of the contract
  const invalidId: RootSuggestionId = "custom";
  // @ts-expect-error suggestions are restricted to supported hosts
  const invalidHost: RuleRootSuggestion["host"] = "hermes";
  // @ts-expect-error availability is a boolean contract field
  const invalidAvailability: RuleRootSuggestion["available"] = "yes";
  assert.equal(suggestion.id, "claude-config");
  assert.equal(suggestion.available, false);
  assert.equal(invalidId, "custom");
  assert.equal(invalidHost, "hermes");
  assert.equal(invalidAvailability, "yes");
});
