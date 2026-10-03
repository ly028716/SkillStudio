import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyRuleFile,
  getRuleToolStatus,
  summarizeRuleContent,
} from "../apps/connector/src/rules/formats.js";

test("test_classifies_claude_rules_only_at_supported_profile_paths", () => {
  assert.equal(classifyRuleFile("security.md", ".claude/rules/security.md", "project"), "claude");
  assert.equal(classifyRuleFile("security.MD", "rules/security.MD", "claude-user"), "claude");
  assert.equal(classifyRuleFile("SKILL.md", ".claude/rules/SKILL.md", "project"), "claude");
  assert.equal(classifyRuleFile("AGENTS.md", "rules/AGENTS.md", "claude-user"), "claude");
  for (const relativePath of ["docs/security.md", ".claude/other.md", "rules/nested/security.md", ".claude/rules/nested/security.md"]) {
    for (const profile of ["project", "claude-user", "codex-user", "agent-skills-user"] as const) {
      assert.equal(classifyRuleFile("security.md", relativePath, profile), null);
    }
  }
  assert.equal(classifyRuleFile("security.md", "rules/security.md", "project"), null);
  assert.equal(classifyRuleFile("security.md", ".claude/rules/security.md", "claude-user"), null);
  for (const profile of ["codex-user", "agent-skills-user"] as const) {
    assert.equal(classifyRuleFile("security.md", "rules/security.md", profile), null);
    assert.equal(classifyRuleFile("security.md", ".claude/rules/security.md", profile), null);
  }
});

test("test_standard_rule_filenames_keep_existing_classification", () => {
  assert.equal(classifyRuleFile("SKILL.md", "project/SKILL.md", "project"), "skill");
  assert.equal(classifyRuleFile("CLAUDE.md", "project/CLAUDE.md", "project"), "claude");
  assert.equal(classifyRuleFile("AGENTS.md", "project/AGENTS.md", "project"), "agents");
  assert.equal(classifyRuleFile("CLAUDE.md", "CLAUDE.md", "claude-user"), "claude");
  assert.equal(classifyRuleFile("SKILL.md", "skills/team/example/SKILL.md", "claude-user"), "skill");
  assert.equal(classifyRuleFile("AGENTS.md", "AGENTS.md", "codex-user"), "agents");
  assert.equal(classifyRuleFile("SKILL.md", "skills/example/SKILL.md", "agent-skills-user"), "skill");
  assert.equal(classifyRuleFile("AGENTS.md", "nested/AGENTS.md", "codex-user"), null);
  assert.equal(classifyRuleFile("CLAUDE.md", "other/CLAUDE.md", "claude-user"), null);
  assert.equal(classifyRuleFile("SKILL.md", "other/SKILL.md", "agent-skills-user"), null);
  assert.equal(classifyRuleFile("skill.md", "skills/example/skill.md", "claude-user"), null);
});

test("classifies documented domestic tool project and user rule paths", () => {
  assert.equal(classifyRuleFile("security.md", ".trae/rules/security.md", "project"), "tool-rule");
  assert.equal(classifyRuleFile("nested.md", ".trae/rules/a/b/c/nested.md", "project"), "tool-rule");
  assert.equal(classifyRuleFile("security.md", ".codebuddy/rules/security.md", "project"), "tool-rule");
  assert.equal(classifyRuleFile("security.md", ".codebuddy/rules/team/security.md", "project"), "tool-rule");
  assert.equal(classifyRuleFile("CODEBUDDY.md", ".codebuddy/CODEBUDDY.md", "project"), "tool-rule");
  assert.equal(classifyRuleFile("CODEBUDDY.md", "CODEBUDDY.md", "project"), "tool-rule");
  assert.equal(classifyRuleFile("security.md", ".qoder/rules/security.md", "project"), "tool-rule");
  assert.equal(classifyRuleFile("SKILL.md", ".dsh/skills/team/SKILL.md", "project"), "skill");
  assert.equal(classifyRuleFile("first.md", "first.md", "trae-user"), "tool-rule");
  assert.equal(classifyRuleFile("CODEBUDDY.md", "CODEBUDDY.md", "workbuddy-user"), "tool-rule");
  assert.equal(classifyRuleFile("security.md", "rules/team/security.md", "workbuddy-user"), "tool-rule");
  assert.equal(classifyRuleFile("SKILL.md", "skills/team/SKILL.md", "workbuddy-user"), "skill");
  assert.equal(classifyRuleFile("AGENTS.md", "AGENTS.md", "workbuddy-user"), "agents");
  assert.equal(classifyRuleFile("AGENTS.md", "AGENTS.md", "deepseek-harness-user"), "agents");
  assert.equal(classifyRuleFile("SKILL.md", "skills/team/SKILL.md", "deepseek-harness-user"), "skill");
  assert.equal(getRuleToolStatus("tool-rule"), "known_path");

  for (const [name, relativePath] of [
    ["too-deep.md", ".trae/rules/a/b/c/d/too-deep.md"],
    ["outside.md", ".trae/other/outside.md"],
    ["nested.md", ".qoder/rules/nested/nested.md"],
    ["CODEBUDDY.local.md", "CODEBUDDY.local.md"],
    ["wrong.md", "other/wrong.md"],
  ]) {
    assert.equal(classifyRuleFile(name!, relativePath!, "project"), null);
  }
  assert.equal(classifyRuleFile("other.md", "nested/other.md", "trae-user"), null);
  assert.equal(classifyRuleFile("CODEBUDDY.md", "nested/CODEBUDDY.md", "workbuddy-user"), null);
  assert.equal(classifyRuleFile("AGENTS.md", "nested/AGENTS.md", "deepseek-harness-user"), null);
});

test("classifies only the three supported rule file names", () => {
  assert.equal(classifyRuleFile("SKILL.md", "SKILL.md", "project"), "skill");
  assert.equal(classifyRuleFile("CLAUDE.md", "CLAUDE.md", "project"), "claude");
  assert.equal(classifyRuleFile("AGENTS.md", "AGENTS.md", "project"), "agents");
  assert.equal(classifyRuleFile("rules.md", "rules.md", "project"), null);
});

test("summarizes BOM-prefixed Skill frontmatter", () => {
  const content = "\uFEFF---\nname: Workspace skill\ndescription: Keeps reviews focused.\n---\n\n# Body\n";

  const summary = summarizeRuleContent("skill", content, "skills");

  assert.deepEqual(summary, {
    title: "Workspace skill",
    summary: "Keeps reviews focused.",
  });
});

test("falls back to directory and first body line for Skills without frontmatter", () => {
  const content = "\n\n# Plain skill instructions\nKeep original content intact.\n";

  assert.deepEqual(summarizeRuleContent("skill", content, "plain-skill"), {
    title: "plain-skill",
    summary: "# Plain skill instructions",
  });
});

test("summarizes CRLF Skill frontmatter", () => {
  const content = "---\r\nname: Windows skill\r\ndescription: Keeps CRLF metadata readable.\r\n---\r\n\r\n# Body\r\n";

  assert.deepEqual(summarizeRuleContent("skill", content, "skills"), {
    title: "Windows skill",
    summary: "Keeps CRLF metadata readable.",
  });
});

test("does not let empty Skill scalars consume the next metadata line", () => {
  const emptyName = "---\nname:\ndescription: Description remains a description.\n---\n# Body\n";
  const emptyDescription = "---\nname: Named skill\ndescription:\n---\n# Body summary\n";

  assert.deepEqual(summarizeRuleContent("skill", emptyName, "fallback-directory"), {
    title: "fallback-directory",
    summary: "Description remains a description.",
  });
  assert.deepEqual(summarizeRuleContent("skill", emptyDescription, "ignored-directory"), {
    title: "Named skill",
    summary: "# Body summary",
  });
});

test("uses directory and first non-empty body line for Claude and Agents files", () => {
  const claudeContent = "\n\n# Claude guidance\nUse concise answers.\n";
  const agentsContent = "\n  Coordinate all agents.\n\nMore details.\n";

  assert.deepEqual(summarizeRuleContent("claude", claudeContent, "backend"), {
    title: "backend",
    summary: "# Claude guidance",
  });
  assert.deepEqual(summarizeRuleContent("agents", agentsContent, "infra"), {
    title: "infra",
    summary: "Coordinate all agents.",
  });
});

test("reports discovery-only tool association states", () => {
  assert.equal(getRuleToolStatus("skill"), "generic");
  assert.equal(getRuleToolStatus("claude"), "known_path");
  assert.equal(getRuleToolStatus("agents"), "generic");
});
