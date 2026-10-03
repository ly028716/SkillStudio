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

test("test_domestic_adapters_report_evidence_backed_discovery_read_write_and_load_boundaries", () => {
  const adapters = listToolAdapters();
  const expected = [
    {
      id: "trae",
      urls: ["https://docs.trae.cn/ide_rules"],
      paths: [".trae/rules/**/*.md", "~/.trae-cn/user_rules/*.md"],
      implementation: /最多支持三层|三层以内/,
    },
    {
      id: "workbuddy",
      urls: [
        "https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Project",
        "https://www.codebuddy.cn/docs/cli/codebuddy-dir",
      ],
      paths: [".codebuddy/rules/**/*.md", ".codebuddy/skills/**/SKILL.md", "~/.codebuddy"],
      implementation: /workbuddy-user profile/,
    },
    {
      id: "qoder",
      urls: ["https://docs.qoder.com/user-guide/rules"],
      paths: [".qoder/rules/*.md", "AGENTS.md"],
      implementation: /没有 Qoder 用户目录候选/,
    },
    {
      id: "deepseek-harness",
      urls: [
        "https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/skills.md",
        "https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/agent-instructions/README.md",
      ],
      paths: [".dsh/skills/**/SKILL.md", ".agents/skills/**/SKILL.md", "~/.dsh/skills/**/SKILL.md"],
      implementation: /Harness 执行状态仍由运行时发现报告为 unsupported/,
    },
  ];

  assert.equal(adapters.some((adapter) => adapter.id === "domestic-tool-pending"), false);
  for (const item of expected) {
    const adapter = adapters.find((entry) => entry.id === item.id);
    assert.ok(adapter, `missing adapter ${item.id}`);
    assert.equal(adapter.schemaVersion, CONTRACT_SCHEMA_VERSION);
    assert.equal(adapter.status, "partial");
    const discovery = adapter.capabilities.find((entry) => entry.key === "discovery");
    assert.ok(discovery);
    assert.equal(discovery.status, "supported");
    for (const url of item.urls) {
      assert.ok(discovery.evidence.some((entry) => entry.kind === "official_documentation" && entry.url === url), `${item.id} should cite ${url}`);
    }
    assert.ok(discovery.evidence.some((entry) => entry.kind === "implementation" && item.implementation.test(entry.claim)), `${item.id} should explain implementation bounds`);
    if (item.id === "workbuddy") {
      assert.ok(discovery.evidence.some((entry) => entry.kind === "official_documentation" && entry.url === "https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Project" && /WorkBuddy.*CodeBuddy Code 一致/.test(entry.claim)), "WorkBuddy evidence should establish its CodeBuddy Code compatibility from the WorkBuddy source");
    }
    const locations = adapter.locations.map((entry) => entry.pattern).join("\n");
    for (const path of item.paths) assert.ok(locations.includes(path), `${item.id} should report ${path}`);
    assert.equal(adapter.capabilities.find((entry) => entry.key === "read")?.status, "supported");
    assert.equal(adapter.capabilities.find((entry) => entry.key === "write")?.status, "supported");
    assert.match(adapter.capabilities.find((entry) => entry.key === "write")!.summary, /不支持新建.*不可.*同步目标/);
    assert.equal(adapter.capabilities.find((entry) => entry.key === "loadVerification")?.status, "unsupported");
    assert.match(adapter.summary, /不验证|不推断|不由本适配器验证|不证明宿主已加载/);
  }
});

test("test_domestic_adapter_docs_replace_the_pending_tool_claim_with_bounded_support", async () => {
  for (const file of ["../README.md", "../docs/development.md"]) {
    const content = await readFile(new URL(file, import.meta.url), "utf8");
    for (const tool of ["Trae", "WorkBuddy", "Qoder", "DeepSeek Harness"]) {
      assert.ok(content.includes(tool), `${file} should document ${tool}`);
    }
    assert.match(content, /用户级候选.*显式|候选.*显式.*授权|路径建议不自动授权/);
    assert.match(content, /不能新建或作为格式转换\/同步目标|不可创建或作为格式转换\/同步目标/);
    assert.match(content, /DeepSeek Harness.*执行.*不支持|执行发现继续标记为 `unsupported`/);
    assert.doesNotMatch(content, /国内工具仍待选型|国内工具尚未选型/);
  }
});
