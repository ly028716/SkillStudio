import type {
  EvaluationCheckComparison,
  EvaluationComparisonJudgment,
  EvaluationExecution,
  EvaluationHost,
  EvaluationHostComparison,
  EvaluationHostStats,
  EvaluationInvocationMode,
  EvaluationRunGroup,
  EvaluationTriggerAssessment,
} from "@skillstudio/contracts";

function average(values: Array<number | null | undefined>): number | null {
  const valid = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  if (valid.length === 0) return null;
  return valid.reduce((sum, value) => sum + value, 0) / valid.length;
}

function allChecksPassed(execution: EvaluationExecution, checkIds: string[]): boolean {
  if (checkIds.length === 0) return execution.status === "succeeded";
  return checkIds.every((id) => execution.checks.find((item) => item.checkId === id)?.status === "passed");
}

function buildTriggerAssessment(
  mode: EvaluationInvocationMode,
  expected: boolean,
  skillRuns: EvaluationExecution[],
): EvaluationTriggerAssessment {
  const succeeded = skillRuns.filter((item) => item.status === "succeeded");
  const totalSkillRuns = succeeded.length;
  const observedCount = succeeded.filter((item) => item.loadEvidence === "observed").length;

  if (totalSkillRuns === 0) {
    return { mode, expected, observedCount: 0, totalSkillRuns: 0, outcome: "unknown", summary: "没有成功完成的启用 Skill 运行，无法判定触发结果。" };
  }
  if (mode === "explicit") {
    if (observedCount === totalSkillRuns) {
      return { mode, expected: true, observedCount, totalSkillRuns, outcome: "hit", summary: `显式调用已加载（${observedCount}/${totalSkillRuns}）。` };
    }
    if (observedCount === 0) {
      return { mode, expected: true, observedCount, totalSkillRuns, outcome: "missed", summary: `未观察到显式调用加载（0/${totalSkillRuns}）。` };
    }
    return { mode, expected: true, observedCount, totalSkillRuns, outcome: "partial", summary: `部分轮次观察到加载（${observedCount}/${totalSkillRuns}）。` };
  }
  if (expected) {
    if (observedCount === totalSkillRuns) {
      return { mode, expected: true, observedCount, totalSkillRuns, outcome: "hit", summary: `正例命中：全部自动触发（${observedCount}/${totalSkillRuns}）。` };
    }
    if (observedCount === 0) {
      return { mode, expected: true, observedCount, totalSkillRuns, outcome: "missed", summary: `正例漏触发：未观察到自动触发（0/${totalSkillRuns}）。` };
    }
    return { mode, expected: true, observedCount, totalSkillRuns, outcome: "partial", summary: `正例不稳定：${observedCount}/${totalSkillRuns} 轮自动触发。` };
  }
  if (observedCount === 0) {
    return { mode, expected: false, observedCount, totalSkillRuns, outcome: "correct-ignore", summary: `负例通过：未误触发（0/${totalSkillRuns}）。` };
  }
  if (observedCount === totalSkillRuns) {
    return { mode, expected: false, observedCount, totalSkillRuns, outcome: "false-positive", summary: `负例误触发：全部误加载（${observedCount}/${totalSkillRuns}）。` };
  }
  return { mode, expected: false, observedCount, totalSkillRuns, outcome: "partial", summary: `负例部分误触发：${observedCount}/${totalSkillRuns} 轮误加载。` };
}

function summarizeStatus(passedCount: number, knownCount: number): string {
  if (knownCount === 0) return "unknown";
  if (passedCount === knownCount) return "passed";
  if (passedCount === 0) return "failed";
  return "mixed";
}

export function compareHostPair(group: EvaluationRunGroup, host: EvaluationHost): EvaluationHostComparison {
  const mode: EvaluationInvocationMode = group.caseSnapshot.invocationMode ?? "explicit";
  const expectedTrigger = mode === "explicit" ? true : (group.caseSnapshot.expectTrigger ?? true);
  const hostExecutions = group.executions.filter((item) => item.host === host);
  const baselineRuns = hostExecutions.filter((item) => !item.skillEnabled);
  const skillRuns = hostExecutions.filter((item) => item.skillEnabled);
  const triggerAssessment = buildTriggerAssessment(mode, expectedTrigger, skillRuns);
  const checkDefs = group.caseSnapshot.checks;
  const checkIds = checkDefs.map((check) => check.id);

  const trialIndices = [...new Set(hostExecutions.map((item) => item.trialIndex ?? 1))].sort((a, b) => a - b);
  const pairs = trialIndices.map((trialIndex) => ({
    trialIndex,
    baseline: baselineRuns.find((item) => (item.trialIndex ?? 1) === trialIndex),
    skill: skillRuns.find((item) => (item.trialIndex ?? 1) === trialIndex),
  }));

  const statsBase = {
    trials: Math.max(group.caseSnapshot.trials ?? 1, trialIndices.length),
    avgBaselineDurationMs: average(baselineRuns.map((item) => item.durationMs)),
    avgSkillDurationMs: average(skillRuns.map((item) => item.durationMs)),
    avgBaselineTokens: average(baselineRuns.map((item) => item.usage?.totalTokens)),
    avgSkillTokens: average(skillRuns.map((item) => item.usage?.totalTokens)),
  };

  if (pairs.length === 0 || pairs.some((pair) => !pair.baseline || !pair.skill) && pairs.length === 1) {
    return {
      host,
      comparable: false,
      reason: "缺少基线或 Skill 运行。",
      checks: [],
      triggerAssessment,
      stats: { ...statsBase, comparableTrials: 0, baselineSuccessRate: null, skillSuccessRate: null, skillPassAtK: null, skillPassAllK: null },
    };
  }

  const comparablePairs = pairs.filter((pair): pair is { trialIndex: number; baseline: EvaluationExecution; skill: EvaluationExecution } => {
    const { baseline, skill } = pair;
    if (!baseline || !skill) return false;
    if (baseline.status !== "succeeded" || skill.status !== "succeeded") return false;
    if (baseline.hostVersion !== skill.hostVersion || baseline.modelId !== skill.modelId || baseline.configuration !== skill.configuration) return false;
    if (baseline.loadEvidence !== "not-observed") return false;
    if (mode === "explicit" && skill.loadEvidence !== "observed") return false;
    return true;
  });

  if (comparablePairs.length === 0) {
    const anyFailed = pairs.some((pair) => !pair.baseline || !pair.skill || pair.baseline.status !== "succeeded" || pair.skill.status !== "succeeded");
    const reason = anyFailed
      ? "至少一组未成功完成，无法给出效果结论。"
      : mode === "explicit"
        ? "无法确认基线隔离、指定 Skill 加载或宿主版本一致。"
        : "无法确认基线隔离或宿主版本一致。";
    const fallbackJudgment: EvaluationComparisonJudgment = anyFailed ? "insufficient-evidence" : "invalid-comparison";
    const firstBase = pairs[0]?.baseline;
    const firstSkill = pairs[0]?.skill;
    return {
      host,
      comparable: false,
      reason,
      checks: checkDefs.map((check) => ({
        checkId: check.id,
        baseline: firstBase?.checks.find((item) => item.checkId === check.id)?.status ?? "unknown",
        skill: firstSkill?.checks.find((item) => item.checkId === check.id)?.status ?? "unknown",
        judgment: fallbackJudgment,
        baselinePassed: 0,
        skillPassed: 0,
        comparableTrials: 0,
      })),
      triggerAssessment,
      stats: { ...statsBase, comparableTrials: 0, baselineSuccessRate: null, skillSuccessRate: null, skillPassAtK: null, skillPassAllK: null },
    };
  }

  const baselineAllPassCount = comparablePairs.filter((pair) => allChecksPassed(pair.baseline, checkIds)).length;
  const skillAllPassCount = comparablePairs.filter((pair) => allChecksPassed(pair.skill, checkIds)).length;
  const stats: EvaluationHostStats = {
    ...statsBase,
    comparableTrials: comparablePairs.length,
    baselineSuccessRate: baselineAllPassCount / comparablePairs.length,
    skillSuccessRate: skillAllPassCount / comparablePairs.length,
    skillPassAtK: skillAllPassCount > 0,
    skillPassAllK: skillAllPassCount === comparablePairs.length,
  };

  const checks: EvaluationCheckComparison[] = checkDefs.map((check) => {
    const perTrial = comparablePairs.map((pair) => ({
      left: pair.baseline.checks.find((item) => item.checkId === check.id)?.status ?? "unknown",
      right: pair.skill.checks.find((item) => item.checkId === check.id)?.status ?? "unknown",
    }));
    const baselinePassed = perTrial.filter((item) => item.left === "passed").length;
    const skillPassed = perTrial.filter((item) => item.right === "passed").length;
    const baselineKnown = perTrial.filter((item) => item.left !== "unknown").length;
    const skillKnown = perTrial.filter((item) => item.right !== "unknown").length;

    if (comparablePairs.length === 1) {
      const { left, right } = perTrial[0]!;
      const judgment: EvaluationComparisonJudgment = left === "unknown" || right === "unknown" ? "insufficient-evidence"
        : left === "failed" && right === "passed" ? "improved"
          : left === "passed" && right === "failed" ? "regressed" : "no-improvement";
      return { checkId: check.id, baseline: left, skill: right, judgment, baselinePassed, skillPassed, comparableTrials: 1 };
    }

    const judgment: EvaluationComparisonJudgment = baselineKnown === 0 || skillKnown === 0 ? "insufficient-evidence"
      : skillPassed > baselinePassed ? "improved"
        : skillPassed < baselinePassed ? "regressed" : "no-improvement";
    return {
      checkId: check.id,
      baseline: summarizeStatus(baselinePassed, baselineKnown),
      skill: summarizeStatus(skillPassed, skillKnown),
      judgment,
      baselinePassed,
      skillPassed,
      comparableTrials: comparablePairs.length,
    };
  });

  const reason = mode === "auto"
    ? `自动触发模式已可比（${comparablePairs.length}/${pairs.length} 轮）；${triggerAssessment.summary}`
    : comparablePairs.length > 1
      ? `已完成 ${comparablePairs.length}/${pairs.length} 轮可比对照（pass@k=${stats.skillPassAtK ? "是" : "否"}，pass^k=${stats.skillPassAllK ? "是" : "否"}）。`
      : "已确认隔离、加载和宿主版本一致。";

  return { host, comparable: true, reason, checks, triggerAssessment, stats };
}
