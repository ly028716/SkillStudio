import assert from "node:assert/strict";
import test from "node:test";

import { convertRule } from "../apps/connector/src/rules/converters.js";

test("copies instruction Markdown exactly and warns about host semantics", () => {
  const source = "# Rule\r\n\r\nKeep  spaces.\r\n";
  for (const [from, to] of [["agents", "claude"], ["claude", "agents"]] as const) {
    const result = convertRule(from, source, to);
    assert.equal(result.content, source);
    assert.equal(result.canConfirm, true);
    assert.deepEqual(result.warnings.map((warning) => warning.kind), ["host_semantics"]);
  }
});

test("maps Skill metadata to title and description without rewriting body", () => {
  const result = convertRule("skill", "---\r\nname: Review\r\ndescription: Careful review\r\n---\r\n# Body\r\nKeep  spaces.\r\n", "agents");
  assert.equal(result.content, "# Review\r\n\r\nCareful review\r\n\r\n# Body\r\nKeep  spaces.\r\n", JSON.stringify(result));
  assert.equal(result.canConfirm, true);
  assert.equal(result.warnings.some((warning) => warning.kind === "host_semantics"), true);
});

test("reports every unmapped Skill frontmatter field", () => {
  const result = convertRule("skill", "---\nname: Review\ndescription: Careful review\nlicense: MIT\nallowed-tools: Read, Write\n---\nBody\n", "claude");
  assert.deepEqual(result.warnings.filter((warning) => warning.kind === "unmapped_field").map((warning) => warning.field), ["license", "allowed-tools"]);
  assert.equal(result.content, "# Review\n\nCareful review\n\nBody\n");
});

test("requires explicit metadata when converting an instruction to Skill", () => {
  const source = "# Existing\n\nDo work.\n";
  const result = convertRule("agents", source, "skill", { name: "Review", description: "Careful review" });
  assert.equal(result.content, '---\nname: "Review"\ndescription: "Careful review"\n---\n' + source);
  assert.equal(result.canConfirm, true);
  assert.equal(convertRule("agents", source, "skill").canConfirm, false);
  assert.equal(convertRule("agents", source, "skill", { name: "Review", description: "" }).canConfirm, false);
});

test("quotes Skill metadata as stable YAML scalars", () => {
  const result = convertRule("claude", "Body", "skill", { name: "a: b", description: "# value" });
  assert.equal(result.content, '---\nname: "a: b"\ndescription: "# value"\n---\nBody');
});

test("preserves scalar metadata as strings across YAML implicit numeric boundaries", () => {
  for (const value of ["0x10", "1e3", "- item", "01", ".inf", "null", "y", "N"]) {
    const emitted = convertRule("agents", "Body", "skill", { name: value, description: value });
    assert.equal(emitted.canConfirm, true, `metadata ${value} should serialize safely`);
    assert.equal(emitted.content, `---\nname: "${value}"\ndescription: "${value}"\n---\nBody`);
    const parsed = convertRule("skill", emitted.content, "agents");
    assert.equal(parsed.canConfirm, true);
    assert.equal(parsed.content, `# ${value}\n\n${value}\n\nBody`);
  }
});

test("blocks unquoted YAML numeric and sequence-looking metadata", () => {
  for (const value of ["0x10", "0o10", "0b11", "1e3", "- item", "? item", ": item", ".inf", ".NaN", "01", "12:20", "2026-09-30", "y", "N"]) {
    const parsed = convertRule("skill", `---\nname: ${value}\ndescription: Safe text\n---\nBody`, "agents");
    assert.equal(parsed.canConfirm, false, `unquoted ${value} must not be treated as a reliable string`);
  }
});

test("blocks malformed or ambiguous Skill frontmatter", () => {
  const cases = [
    "---\nname: Review\ndescription: Good\nBody",
    "---\nname: Review\ndescription: Good\nname: Duplicate\n---\nBody",
    "---\nname: [Review]\ndescription: Good\n---\nBody",
    "---\nname: Review\ndescription: |\n  Two lines\n---\nBody",
    "---\nname: Review\n---\nBody",
    "---\nname: # comment\ndescription: Good\n---\nBody",
    '---\nname: "Review\\nInjected"\ndescription: Good\n---\nBody',
    "---\nname: '&alias'\ndescription: '   '\n---\nBody",
  ];
  for (const source of cases) {
    const result = convertRule("skill", source, "agents");
    assert.equal(result.canConfirm, false);
    assert.equal(result.warnings.some((warning) => warning.kind === "blocking"), true);
  }
});

test("same-format sync copies content without conversion warnings", () => {
  const source = "---\nnot: parsed\n";
  assert.deepEqual(convertRule("skill", source, "skill"), { content: source, warnings: [], canConfirm: true });
});
