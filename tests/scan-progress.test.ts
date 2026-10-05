import assert from "node:assert/strict";
import test from "node:test";

import { createScanTargets, markScanTarget, scanProgressLabel, scanTargetStatusLabel } from "../apps/web/src/features/rules/scan-progress.js";

test("scan progress shows waiting, active, and finished roots with a real directory count", () => {
  const roots = [{ id: "root-a", path: "C:\\rules-a" }, { id: "root-b", path: "C:\\rules-b" }, { id: "root-c", path: "C:\\rules-c" }];
  const initial = createScanTargets(roots);
  assert.deepEqual(initial.map(({ status }) => status), ["waiting", "waiting", "waiting"]);
  assert.equal(scanProgressLabel(initial), "0 / 3 个目录");

  const scanning = markScanTarget(initial, "root-a", "scanning");
  assert.equal(scanTargetStatusLabel(scanning[0]!.status), "正在扫描");
  const partial = markScanTarget(scanning, "root-a", "partial");
  const next = markScanTarget(partial, "root-b", "scanning");
  assert.deepEqual(next.map(({ status }) => status), ["partial", "scanning", "waiting"]);
  assert.equal(scanProgressLabel(next), "1 / 3 个目录");
  assert.equal(scanTargetStatusLabel("failed"), "扫描失败");
});
