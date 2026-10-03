import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { CONTRACT_SCHEMA_VERSION } from "@skillstudio/contracts";
import { listToolAdapters } from "../apps/connector/src/adapters/registry.js";

test("test_claude_and_codex_discovery_capabilities_match_supported_paths", () => {
  const adapters = listToolAdapters();
  for (const id of ["claude-code", "codex"]) {
    const adapter = adapters.find((entry) => entry.id === id);
    assert.ok(adapter);
    assert.equal(adapter.schemaVersion, CONTRACT_SCHEMA_VERSION);
    assert.equal(adapter.status, "partial");
    const discovery = adapter.capabilities.find((entry) => entry.key === "discovery");
    assert.ok(discovery);
    assert.equal(discovery.status, "supported");
    assert.ok(discovery.evidence.some((entry) => entry.kind === "official_documentation" && entry.url));
    assert.ok(discovery.evidence.some((entry) => entry.kind === "implementation"));
    assert.match(discovery.summary, /候选查询不自动授权/);
    const loadVerification = adapter.capabilities.find((entry) => entry.key === "loadVerification");
    assert.ok(loadVerification);
    assert.equal(loadVerification.status, "unsupported");
    assert.ok(loadVerification.evidence.some((entry) => entry.claim.includes("保存成功不代表工具已加载")));

    const locations = adapter.locations.map((entry) => `${entry.pattern} ${entry.purpose}`).join("\n");
    const evidence = discovery.evidence.map((entry) => entry.claim).join("\n");
    if (id === "claude-code") {
      assert.ok(locations.includes(".claude/rules/*.md"));
      assert.ok(locations.includes("<Claude 配置根>/rules/*.md"));
      assert.ok(locations.includes("<Claude 配置根>/skills/**/SKILL.md"));
      assert.match(locations, /CLAUDE_CONFIG_DIR.*~\/\.claude/);
      assert.match(discovery.summary, /直接子文件.*大小写不敏感/);
      assert.ok(evidence.includes(".claude/rules/*.md") && evidence.includes("rules/*.md"));
      assert.match(evidence, /保留实际文件名.*拒绝更深层/);
      assert.doesNotMatch(JSON.stringify(adapter), /尚未进入扫描索引|尚不索引|未索引的 rules|尚未进入索引/);
    } else {
      assert.ok(locations.includes("~/.codex/AGENTS.md"));
      assert.ok(locations.includes("~/.agents/skills/**/SKILL.md"));
      assert.ok(evidence.includes(".codex/AGENTS.md") && evidence.includes(".agents/skills/**/SKILL.md"));
      assert.match(evidence, /未选候选不扫描/);
    }
  }
  const skills = adapters.find((entry) => entry.id === "agent-skills");
  assert.ok(skills);
  assert.ok(skills.locations.some((entry) => entry.scope === "user" && entry.pattern.includes("~/.agents/skills/**/SKILL.md")));
  assert.match(skills.capabilities.find((entry) => entry.key === "discovery")!.summary, /候选显式授权/);
});

test("test_product_docs_describe_opt_in_host_discovery_without_stale_claude_claims", async () => {
  for (const file of ["../README.md", "../docs/development.md"]) {
    const content = await readFile(new URL(file, import.meta.url), "utf8");
    for (const pattern of ["CLAUDE_CONFIG_DIR", "~/.claude", "~/.codex", "~/.agents", ".claude/rules/*.md", "rules/*.md", "路径建议不自动授权"]) {
      assert.ok(content.includes(pattern), `${file} should describe ${pattern}`);
    }
    assert.match(content, /默认均未勾选/);
    assert.match(content, /手动项目根/);
    assert.match(content, /直接子文件/);
    assert.doesNotMatch(content, /尚未纳入扫描|尚未进入索引|尚不索引/);
  }
});
