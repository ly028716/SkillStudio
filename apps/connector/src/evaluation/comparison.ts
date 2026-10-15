import type { EvaluationComparisonJudgment, EvaluationHost, EvaluationHostComparison, EvaluationRunGroup } from "@skillstudio/contracts";

export function compareHostPair(group: EvaluationRunGroup, host: EvaluationHost): EvaluationHostComparison {
  const baseline = group.executions.find((item) => item.host === host && !item.skillEnabled);
  const skill = group.executions.find((item) => item.host === host && item.skillEnabled);
  if (!baseline || !skill) return { host, comparable: false, reason: "缺少基线或 Skill 运行。", checks: [] };
  if (baseline.status !== "succeeded" || skill.status !== "succeeded") {
    return { host, comparable: false, reason: "至少一组未成功完成，无法给出效果结论。", checks: group.caseSnapshot.checks.map((check) => ({
      checkId: check.id, baseline: baseline.checks.find((item) => item.checkId === check.id)?.status ?? "unknown",
      skill: skill.checks.find((item) => item.checkId === check.id)?.status ?? "unknown", judgment: "insufficient-evidence" })) };
  }
  if (baseline.hostVersion !== skill.hostVersion || baseline.modelId !== skill.modelId || baseline.configuration !== skill.configuration
    || baseline.loadEvidence !== "not-observed" || skill.loadEvidence !== "observed") {
    return { host, comparable: false, reason: "无法确认基线隔离、指定 Skill 加载或宿主版本一致。", checks: group.caseSnapshot.checks.map((check) => ({
      checkId: check.id, baseline: baseline.checks.find((item) => item.checkId === check.id)?.status ?? "unknown",
      skill: skill.checks.find((item) => item.checkId === check.id)?.status ?? "unknown", judgment: "invalid-comparison" })) };
  }
  return { host, comparable: true, reason: "已确认隔离、加载和宿主版本一致。", checks: group.caseSnapshot.checks.map((check) => {
    const left = baseline.checks.find((item) => item.checkId === check.id)?.status ?? "unknown";
    const right = skill.checks.find((item) => item.checkId === check.id)?.status ?? "unknown";
    const judgment: EvaluationComparisonJudgment = left === "unknown" || right === "unknown" ? "insufficient-evidence"
      : left === "failed" && right === "passed" ? "improved"
        : left === "passed" && right === "failed" ? "regressed" : "no-improvement";
    return { checkId: check.id, baseline: left, skill: right, judgment };
  }) };
}
