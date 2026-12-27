import type {
  EvaluationExecution,
  EvaluationFileDiff,
  EvaluationHostComparison,
  EvaluationInvocationMode,
} from "@skillstudio/contracts";

export type CiFailOnPolicy = "none" | "regression" | "invalid" | "failure";

export interface CliCaseReport {
  caseId: string;
  caseName: string;
  invocationMode: EvaluationInvocationMode;
  expectTrigger: boolean;
  trials: number;
  skillDigest: string;
  fixtureDigest: string;
  status: string;
  comparisons: EvaluationHostComparison[];
  executions: EvaluationExecution[];
  diffs: Record<string, EvaluationFileDiff[]>;
}

export interface CliEvaluationReport {
  schemaVersion: "2026-12-27";
  generatedAt: string;
  configPath: string;
  failOn: CiFailOnPolicy;
  gatePassed: boolean;
  gateReasons: string[];
  cases: CliCaseReport[];
}

export function evaluateCiGate(cases: CliCaseReport[], failOn: CiFailOnPolicy): { passed: boolean; reasons: string[] } {
  if (failOn === "none") return { passed: true, reasons: [] };
  const reasons: string[] = [];

  for (const item of cases) {
    for (const comparison of item.comparisons) {
      if (comparison.triggerAssessment && comparison.triggerAssessment.mode === "auto") {
        const outcome = comparison.triggerAssessment.outcome;
        if (outcome === "missed" || outcome === "false-positive" || outcome === "partial") {
          reasons.push(`${item.caseId} [${comparison.host}]：触发评估未通过（${comparison.triggerAssessment.summary}）`);
        }
      }
      for (const check of comparison.checks) {
        if (check.judgment === "regressed") {
          reasons.push(`${item.caseId} [${comparison.host}]：检查项 ${check.checkId} 出现退步`);
        }
      }
      if ((failOn === "invalid" || failOn === "failure") && !comparison.comparable) {
        reasons.push(`${item.caseId} [${comparison.host}]：对照无效（${comparison.reason}）`);
      }
    }
    if (failOn === "failure") {
      for (const exec of item.executions) {
        if (exec.status !== "succeeded") {
          reasons.push(`${item.caseId} [${exec.host}${exec.skillEnabled ? "+skill" : "-base"}#${exec.trialIndex ?? 1}]：执行状态为 ${exec.status}`);
        }
        if (exec.skillEnabled) {
          for (const check of exec.checks) {
            if (check.status === "failed") {
              reasons.push(`${item.caseId} [${exec.host}+skill#${exec.trialIndex ?? 1}]：检查项 ${check.checkId} 失败`);
            }
          }
        }
      }
    }
  }

  return { passed: reasons.length === 0, reasons };
}

export function buildCliReport(configPath: string, failOn: CiFailOnPolicy, cases: CliCaseReport[]): CliEvaluationReport {
  const gate = evaluateCiGate(cases, failOn);
  return {
    schemaVersion: "2026-12-27",
    generatedAt: new Date().toISOString(),
    configPath,
    failOn,
    gatePassed: gate.passed,
    gateReasons: gate.reasons,
    cases,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "未知";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return "未知";
  return Math.round(tokens).toLocaleString();
}

function renderDiffHtml(diff: string): string {
  return diff.split("\n").map((line) => {
    const cls = line.startsWith("+++") || line.startsWith("---")
      ? "diff-meta"
      : line.startsWith("@@")
        ? "diff-hunk"
        : line.startsWith("+")
          ? "diff-add"
          : line.startsWith("-")
            ? "diff-del"
            : "diff-ctx";
    return `<span class="${cls}">${escapeHtml(line)}</span>`;
  }).join("\n");
}

export function renderHtmlReport(report: CliEvaluationReport): string {
  const gateClass = report.gatePassed ? "good" : "bad";
  const gateLabel = report.gatePassed ? "CI 门禁通过" : "CI 门禁未通过";
  const reasonsHtml = report.gateReasons.length === 0
    ? ""
    : `<ul class="reasons">${report.gateReasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}</ul>`;

  const casesHtml = report.cases.map((item) => {
    const comparisonsHtml = item.comparisons.map((comp) => {
      const triggerHtml = comp.triggerAssessment
        ? `<div class="trigger"><strong>触发评估：</strong><span>${escapeHtml(comp.triggerAssessment.summary)}</span> <span class="pill">${escapeHtml(comp.triggerAssessment.outcome)}</span></div>`
        : "";
      const statsHtml = comp.stats
        ? `<div class="stats">
            <span>轮次：<strong>${comp.stats.comparableTrials}/${comp.stats.trials}</strong></span>
            <span>pass@k：<strong>${comp.stats.skillPassAtK === null ? "未知" : comp.stats.skillPassAtK ? "通过" : "未通过"}</strong></span>
            <span>pass^k：<strong>${comp.stats.skillPassAllK === null ? "未知" : comp.stats.skillPassAllK ? "通过" : "未通过"}</strong></span>
            <span>基线均耗：<strong>${escapeHtml(formatDuration(comp.stats.avgBaselineDurationMs))}</strong></span>
            <span>Skill 均耗：<strong>${escapeHtml(formatDuration(comp.stats.avgSkillDurationMs))}</strong></span>
            <span>基线 Tokens：<strong>${escapeHtml(formatTokens(comp.stats.avgBaselineTokens))}</strong></span>
            <span>Skill Tokens：<strong>${escapeHtml(formatTokens(comp.stats.avgSkillTokens))}</strong></span>
          </div>`
        : "";
      const rows = comp.checks.map((check) => {
        const counts = check.comparableTrials && check.comparableTrials > 1
          ? ` (${check.skillPassed ?? 0}/${check.comparableTrials})`
          : "";
        return `<tr>
          <td>${escapeHtml(check.checkId)}</td>
          <td>${escapeHtml(check.baseline)}</td>
          <td>${escapeHtml(check.skill)}${escapeHtml(counts)}</td>
          <td><span class="pill ${check.judgment === "improved" ? "good" : check.judgment === "regressed" ? "bad" : ""}">${escapeHtml(check.judgment)}</span></td>
        </tr>`;
      }).join("");
      return `<section class="host-card">
        <div class="host-head"><h3>${escapeHtml(comp.host)}</h3><span class="pill ${comp.comparable ? "good" : "bad"}">${comp.comparable ? "可比" : "不可比"}</span></div>
        <p class="muted">${escapeHtml(comp.reason)}</p>
        ${triggerHtml}
        ${statsHtml}
        <table><thead><tr><th>检查项</th><th>基线</th><th>Skill</th><th>判定</th></tr></thead><tbody>${rows}</tbody></table>
      </section>`;
    }).join("");

    const execHtml = item.executions.map((exec) => {
      const diffs = item.diffs[exec.id] ?? [];
      const diffBlock = diffs.length === 0 ? "" : `<details><summary>文件 Diff（${diffs.length} 个文件）</summary>${diffs.map((file) =>
        `<div class="diff-box"><div class="diff-title">${escapeHtml(file.path)} (${escapeHtml(file.status)})</div><pre>${renderDiffHtml(file.diff)}</pre></div>`).join("")}</details>`;
      return `<details class="exec">
        <summary>${escapeHtml(exec.host)} · ${exec.skillEnabled ? "+ Skill" : "基线"} · 第 ${exec.trialIndex ?? 1} 轮 · ${escapeHtml(exec.status)} · ${escapeHtml(formatDuration(exec.durationMs))}</summary>
        <pre class="answer">${escapeHtml(exec.finalAnswer || "(无最终回答)")}</pre>
        ${diffBlock}
      </details>`;
    }).join("");

    return `<article class="case-card">
      <header>
        <div><h2>${escapeHtml(item.caseName)}</h2><small>ID: ${escapeHtml(item.caseId)} · 模式: ${escapeHtml(item.invocationMode)} · 轮次: ${item.trials} · Skill ${escapeHtml(item.skillDigest.slice(0, 8))} · Snapshot ${escapeHtml(item.fixtureDigest.slice(0, 8))}</small></div>
        <span class="pill">${escapeHtml(item.status)}</span>
      </header>
      ${comparisonsHtml}
      <div class="exec-list"><h4>执行明细</h4>${execHtml}</div>
    </article>`;
  }).join("");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>SkillStudio 评测报告</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #07141f; color: #e9f2fa; padding: 28px; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 16px; border: 1px solid #2b4658; border-radius: 12px; padding: 20px 24px; background: #0e2130; margin-bottom: 20px; }
  .top h1 { margin: 0 0 6px; font-size: 24px; }
  .muted { color: #91adbc; font-size: 13px; margin: 6px 0; }
  .pill { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #1c3647; color: #cde2ec; border: 1px solid #3f6073; }
  .pill.good { background: #15403b; color: #92ead2; border-color: #2f8b7d; }
  .pill.bad { background: #492a22; color: #ffc29c; border-color: #9e5c44; }
  .reasons { margin: 0 0 20px; padding: 14px 20px 14px 36px; border: 1px solid #8a4a45; border-radius: 10px; background: #2c1b1d; color: #ffc6be; font-size: 13px; }
  .case-card { border: 1px solid #2b4658; border-radius: 12px; background: #0e2130; padding: 20px; margin-bottom: 20px; }
  .case-card header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
  .case-card h2 { margin: 0 0 4px; font-size: 19px; }
  .case-card small { color: #87a6b6; }
  .host-card { border: 1px solid #254151; border-radius: 9px; padding: 14px; background: #0a1b28; margin-bottom: 12px; }
  .host-head { display: flex; justify-content: space-between; align-items: center; }
  .host-head h3 { margin: 0; font-size: 15px; }
  .trigger { margin: 10px 0; padding: 8px 12px; border-radius: 7px; background: #112a3a; font-size: 13px; }
  .stats { display: flex; flex-wrap: wrap; gap: 10px 16px; margin: 10px 0; padding: 8px 12px; border-radius: 7px; background: #0d2231; font-size: 12px; color: #9eb7c5; }
  .stats strong { color: #dff2f8; }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #203948; }
  th { color: #8bb0c2; background: #122c3e; }
  details.exec { margin-top: 8px; border: 1px solid #244050; border-radius: 7px; padding: 8px 12px; background: #091824; }
  details summary { cursor: pointer; font-weight: 600; font-size: 13px; }
  pre { margin: 8px 0 0; padding: 10px; border-radius: 6px; background: #06121c; overflow-x: auto; font-size: 12px; line-height: 1.5; white-space: pre-wrap; }
  pre span { display: block; }
  .diff-box { margin-top: 8px; border: 1px solid #2a4859; border-radius: 6px; overflow: hidden; }
  .diff-title { padding: 6px 10px; background: #132d3f; font-size: 12px; font-weight: 700; }
  .diff-meta { color: #9fc4d4; font-weight: 700; }
  .diff-hunk { color: #71cde0; background: #113044; }
  .diff-add { color: #a7f3d0; background: #0f3a2e; }
  .diff-del { color: #fecaca; background: #411d20; }
  .diff-ctx { color: #b5cad4; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <h1>SkillStudio 评测报告</h1>
      <div class="muted">配置：${escapeHtml(report.configPath)} · 生成时间：${escapeHtml(report.generatedAt)} · 门禁策略：${escapeHtml(report.failOn)}</div>
    </div>
    <span class="pill ${gateClass}">${escapeHtml(gateLabel)}</span>
  </div>
  ${reasonsHtml}
  ${casesHtml}
</div>
</body>
</html>`;
}
