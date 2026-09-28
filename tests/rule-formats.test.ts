import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyRuleFile,
  getRuleToolStatus,
  summarizeRuleContent,
} from "../apps/connector/src/rules/formats.js";

test("classifies only the three supported rule file names", () => {
  assert.equal(classifyRuleFile("SKILL.md"), "skill");
  assert.equal(classifyRuleFile("CLAUDE.md"), "claude");
  assert.equal(classifyRuleFile("AGENTS.md"), "agents");
  assert.equal(classifyRuleFile("rules.md"), null);
});

test("summarizes BOM-prefixed Skill frontmatter without changing content", () => {
  const content = "\uFEFF---\nname: Workspace skill\ndescription: Keeps reviews focused.\n---\n\n# Body\n";

  const summary = summarizeRuleContent("skill", content, "skills");

  assert.deepEqual(summary, {
    title: "Workspace skill",
    summary: "Keeps reviews focused.",
  });
  assert.equal(content, "\uFEFF---\nname: Workspace skill\ndescription: Keeps reviews focused.\n---\n\n# Body\n");
});

test("falls back to directory and first body line for Skills without frontmatter", () => {
  const content = "\n\n# Plain skill instructions\nKeep original content intact.\n";

  assert.deepEqual(summarizeRuleContent("skill", content, "plain-skill"), {
    title: "plain-skill",
    summary: "# Plain skill instructions",
  });
  assert.equal(content, "\n\n# Plain skill instructions\nKeep original content intact.\n");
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
  assert.equal(claudeContent, "\n\n# Claude guidance\nUse concise answers.\n");
  assert.equal(agentsContent, "\n  Coordinate all agents.\n\nMore details.\n");
});

test("reports discovery-only tool association states", () => {
  assert.equal(getRuleToolStatus("skill"), "generic");
  assert.equal(getRuleToolStatus("claude"), "known_path");
  assert.equal(getRuleToolStatus("agents"), "generic");
});
