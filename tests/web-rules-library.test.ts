import assert from "node:assert/strict";
import test from "node:test";

import type { RuleSummary } from "@skillstudio/contracts";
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
