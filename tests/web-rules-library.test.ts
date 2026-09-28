import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import type { ConnectorSessionClient } from "../apps/web/src/api/client.js";
import { createConnectorSessionClient } from "../apps/web/src/api/client.js";
import type { RuleSummary } from "@skillstudio/contracts";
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
