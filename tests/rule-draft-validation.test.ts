import assert from "node:assert/strict";
import test from "node:test";

import { MAX_RULE_BYTES } from "@skillstudio/contracts";
import { validateRuleDraft } from "../apps/web/src/features/rules/rule-draft-validation.js";

test("rule draft validation counts UTF-8 bytes and reports Skill metadata guidance", () => {
  const validSkill = validateRuleDraft("skill", "---\nname: review\ndescription: Review safely\n---\n# Review");
  assert.equal(validSkill.error, null);
  assert.equal(validSkill.warning, null);
  assert.equal(validSkill.lineCount, 5);
  assert.equal(validateRuleDraft("agents", "你好").byteLength, 6);
  assert.match(validateRuleDraft("skill", "# Missing metadata").warning ?? "", /不阻止保存/);

  const oversized = validateRuleDraft("agents", "x".repeat(MAX_RULE_BYTES + 1));
  assert.equal(oversized.byteLength, MAX_RULE_BYTES + 1);
  assert.match(oversized.error ?? "", /超过 1 MiB/);
});
