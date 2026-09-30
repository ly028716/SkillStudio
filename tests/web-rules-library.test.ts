import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import type { ConnectorSessionClient } from "../apps/web/src/api/client.js";
import { createConnectorSessionClient } from "../apps/web/src/api/client.js";
import type { RuleDetail, RuleSummary, SyncPreview, SyncRecord } from "@skillstudio/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as syncPanel from "../apps/web/src/features/sync/SyncPreviewPanel.js";
import { createConnectorServer } from "../apps/connector/src/http/server.js";
import * as library from "../apps/web/src/features/rules/RulesLibraryPage.js";

const rules: RuleSummary[] = [
  {
    schemaVersion: "2026-09-10",
    id: "skill-rule",
    rootId: "workspace-a",
    relativePath: "skills/review/SKILL.md",
    fileName: "SKILL.md",
    format: "skill",
    title: "Review playbook",
    summary: "Keep changes narrow.",
    contentVersion: "sha256:review",
    toolStatus: "known_path",
  },
  {
    schemaVersion: "2026-09-10",
    id: "agents-rule",
    rootId: "workspace-b",
    relativePath: "AGENTS.md",
    fileName: "AGENTS.md",
    format: "agents",
    title: "Agent instructions",
    summary: "Coordinate the implementation.",
    contentVersion: "sha256:agents",
    toolStatus: "generic",
  },
];

test("filterRules combines keyword, root, and format without inspecting document content", () => {
  const filterRules = (library as Record<string, unknown>).filterRules;
  assert.equal(typeof filterRules, "function", "expected filterRules to be exported");

  const result = (filterRules as (items: RuleSummary[], filters: { query: string; rootId: string; format: "all" | RuleSummary["format"] }) => RuleSummary[])(
    rules,
    { query: "review", rootId: "workspace-a", format: "skill" },
  );

  assert.deepEqual(result.map((rule) => rule.id), ["skill-rule"]);
  assert.deepEqual(
    (filterRules as (items: RuleSummary[], filters: { query: string; rootId: string; format: "all" | RuleSummary["format"] }) => RuleSummary[])(
      rules,
      { query: "implementation", rootId: "all", format: "all" },
    ).map((rule) => rule.id),
    ["agents-rule"],
  );
});

test("ruleStatusLabel describes known paths without claiming a rule is loaded", () => {
  const ruleStatusLabel = (library as Record<string, unknown>).ruleStatusLabel;
  assert.equal(typeof ruleStatusLabel, "function", "expected ruleStatusLabel to be exported");

  const label = ruleStatusLabel as (status: RuleSummary["toolStatus"]) => string;
  assert.equal(label("known_path"), "已知工具路径");
  assert.doesNotMatch(label("known_path"), /加载|loaded/i);
  assert.equal(label("generic"), "通用规则文件");
  assert.equal(label("unknown"), "工具归属待确认");
});

test("pairAndLoadRules bootstraps the in-memory Bearer session before loading rules", async () => {
  const pairAndLoadRules = (library as Record<string, unknown>).pairAndLoadRules;
  assert.equal(typeof pairAndLoadRules, "function", "expected paired rule loading helper to be exported");
  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-rules-page-"));
  await writeFile(path.join(root, "AGENTS.md"), "# Paired rules\n", "utf8");
  const connector = createConnectorServer({ port: 0, bootstrapToken: "pair-token" });
  const port = await connector.listen();
  try {
    const api = createConnectorSessionClient(fetch, `http://127.0.0.1:${port}`);
    const listed = await (pairAndLoadRules as (client: ConnectorSessionClient, token: string, roots: string[]) => Promise<RuleSummary[]>)(api, "pair-token", [root]);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.fileName, "AGENTS.md");
  } finally {
    await connector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("restores paired rules when navigating back to the rules library with the retained App session", async () => {
  const restorePairedRules = (library as Record<string, unknown>).restorePairedRules;
  assert.equal(typeof restorePairedRules, "function", "expected retained-session restore helper to be exported");
  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-rules-return-"));
  await writeFile(path.join(root, "CLAUDE.md"), "# Return to rules\n", "utf8");
  const connector = createConnectorServer({ port: 0, bootstrapToken: "return-token" });
  const port = await connector.listen();
  try {
    const appRetainedApi = createConnectorSessionClient(fetch, `http://127.0.0.1:${port}`);
    await appRetainedApi.bootstrap("return-token", [root]);
    const restored = await (restorePairedRules as (client: ConnectorSessionClient) => Promise<RuleSummary[]>)(appRetainedApi);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.fileName, "CLAUDE.md");
  } finally {
    await connector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRuleDetail returns an explicit error state when detail retrieval fails", async () => {
  const loadRuleDetail = (library as Record<string, unknown>).loadRuleDetail;
  assert.equal(typeof loadRuleDetail, "function", "expected detail state helper to be exported");
  const api = { getRule: async () => Promise.reject(new Error("detail unavailable")) } as unknown as ConnectorSessionClient;
  const result = await (loadRuleDetail as (client: ConnectorSessionClient, id: string) => Promise<{ status: string }>)(api, "missing-rule");
  assert.deepEqual(result, { status: "error" });
});

const preview: SyncPreview = { schemaVersion: "2026-09-10", previewId: "preview-1", expiresAt: "2099-09-10T12:05:00.000Z", source: { id: "agents-rule", rootId: "workspace-b", path: "AGENTS.md", format: "agents", version: "sha256:agents", title: "Agent instructions" }, target: { rootId: "workspace-a", directory: "target", relativePath: "target/CLAUDE.md", absolutePath: "C:\\rules\\target\\CLAUDE.md", format: "claude", state: "existing", contentVersion: "sha256:old", currentContent: "old\nsame" }, content: "new\nsame", warnings: [{ kind: "host_semantics", message: "Host discovery differs." }], canConfirm: true };

test("line diff identifies replacement and unchanged lines", () => {
  const diff = (syncPanel as Record<string, unknown>).buildLineDiff as (before: string, after: string) => { kind: string; text: string }[];
  assert.equal(typeof diff, "function");
  assert.deepEqual(diff("old\nsame", "new\nsame"), [
    { kind: "removed", text: "old" }, { kind: "added", text: "new" }, { kind: "same", text: "same" },
  ]);
});

test("preview view exposes target path, versions, warnings and read-only result before confirmation", () => {
  const View = (syncPanel as Record<string, unknown>).SyncPreviewView as Parameters<typeof createElement>[0];
  assert.equal(typeof View, "function");
  const markup = renderToStaticMarkup(createElement(View, { preview, confirming: false, stale: false, onConfirm: () => undefined }));
  assert.match(markup, /C:\\rules\\target\\CLAUDE\.md/);
  assert.match(markup, /sha256:agents/);
  assert.match(markup, /sha256:old/);
  assert.match(markup, /Host discovery differs/);
  assert.match(markup, /readOnly=""/);
  assert.match(markup, /确认写入目标文件/);
  assert.doesNotMatch(markup, /disabled=""[^>]*>确认写入目标文件/);
  assert.doesNotMatch(markup, /工具已加载/);
});

test("blocking preview and stale preview disable confirmation", () => {
  const View = (syncPanel as Record<string, unknown>).SyncPreviewView as Parameters<typeof createElement>[0];
  const blocked = renderToStaticMarkup(createElement(View, { preview: { ...preview, canConfirm: false, warnings: [{ kind: "blocking", message: "Cannot map." }] }, confirming: false, stale: false, onConfirm: () => undefined }));
  const stale = renderToStaticMarkup(createElement(View, { preview, confirming: false, stale: true, onConfirm: () => undefined }));
  assert.match(blocked, /Cannot map/);
  assert.match(blocked, /disabled=""[^>]*>确认写入目标文件/);
  assert.match(stale, /disabled=""[^>]*>确认写入目标文件/);
});

test("sync panel selects an authorized target and requires Skill metadata", () => {
  const Panel = (syncPanel as Record<string, unknown>).SyncPreviewPanel as Parameters<typeof createElement>[0];
  const source: RuleDetail = { ...rules[1]!, content: "# Agent instructions" };
  const markup = renderToStaticMarkup(createElement(Panel, { api: {} as ConnectorSessionClient, source, roots: [{ schemaVersion: "2026-09-10", id: "workspace-a", path: "C:\\rules" }], onComplete: () => undefined, onCancel: () => undefined }));
  assert.match(markup, /C:\\rules/);
  assert.match(markup, /目标格式/);
  assert.match(markup, /相对目录/);
  assert.match(markup, /生成预览/);
});

test("sync outcome copy distinguishes disk write, unchanged content and conflict", () => {
  const label = (syncPanel as Record<string, unknown>).syncOutcomeLabel as (status: SyncRecord["status"]) => string;
  assert.match(label("created"), /目标文件已写入/);
  assert.match(label("updated"), /目标文件已写入/);
  assert.match(label("unchanged"), /内容未变化/);
  assert.match(label("conflict"), /重新预览/);
  assert.doesNotMatch(label("created"), /工具已加载/);
});
