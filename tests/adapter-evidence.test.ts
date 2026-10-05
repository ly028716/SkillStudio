import assert from "node:assert/strict";
import test from "node:test";

import { adapterEvidenceMeta } from "../apps/web/src/features/adapters/evidence-labels.js";

test("adapter evidence explains what each source type can and cannot establish", () => {
  assert.deepEqual(adapterEvidenceMeta("official_documentation"), {
    label: "官方文档约定",
    scope: "说明工具公开的规则位置或使用约定，不证明本机已发现或加载。",
  });
  assert.deepEqual(adapterEvidenceMeta("implementation"), {
    label: "SkillStudio 当前实现",
    scope: "说明本应用当前扫描或文件操作范围，不证明目标工具已加载。",
  });
  assert.deepEqual(adapterEvidenceMeta("manual"), {
    label: "人工范围声明",
    scope: "说明当前明确的产品边界，不作为宿主能力的运行证据。",
  });
});
