import path from "node:path";
import type { EvaluationCaseInput, EvaluationCheckDefinition, EvaluationHumanReview } from "@skillstudio/contracts";

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function keys(value: Record<string, unknown>, allowed: string[]): boolean { return Object.keys(value).every((key) => allowed.includes(key)); }
function bounded(value: unknown, max: number): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= max; }
function relative(value: string): boolean {
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) return false;
  const segments = value.split(/[\\/]/);
  return segments.every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\0"));
}

export function parseCaseInput(value: unknown): EvaluationCaseInput | null {
  if (!record(value) || !keys(value, ["name", "skillRuleId", "codexModel", "claudeModel", "projectPath", "task", "expected", "prohibited", "checks", "humanChecks", "timeoutSeconds", "writePolicy"])) return null;
  if (!bounded(value.name, 120) || !bounded(value.skillRuleId, 200)
    || !bounded(value.codexModel, 120) || !/^[a-zA-Z0-9._:/-]+$/.test(value.codexModel)
    || !bounded(value.claudeModel, 120) || !/^[a-zA-Z0-9._:/-]+$/.test(value.claudeModel)
    || !bounded(value.projectPath, 1000) || !path.isAbsolute(value.projectPath)
    || !bounded(value.task, 20_000) || !bounded(value.expected, 4000) || typeof value.prohibited !== "string" || value.prohibited.length > 4000
    || !Number.isSafeInteger(value.timeoutSeconds) || (value.timeoutSeconds as number) < 30 || (value.timeoutSeconds as number) > 3600
    || (value.writePolicy !== "read-only" && value.writePolicy !== "workspace-write")
    || !Array.isArray(value.checks) || value.checks.length < 1 || value.checks.length > 30
    || !Array.isArray(value.humanChecks) || value.humanChecks.length > 20 || !value.humanChecks.every((item) => bounded(item, 500))) return null;
  const checks: EvaluationCheckDefinition[] = [];
  for (const item of value.checks) {
    if (!record(item) || !keys(item, ["id", "kind", "target", "value"]) || !bounded(item.id, 80) || typeof item.target !== "string" || item.target.length > 1000
      || !["file-exists", "file-unchanged", "text-contains", "text-excludes", "answer-contains", "answer-excludes", "command"].includes(String(item.kind))
      || (item.value !== undefined && (typeof item.value !== "string" || item.value.length > 4000))) return null;
    if (item.kind !== "command" && item.kind !== "answer-contains" && item.kind !== "answer-excludes" && !relative(item.target)) return null;
    if (item.kind === "command" && !bounded(item.target, 1000)) return null;
    if ((item.kind === "text-contains" || item.kind === "text-excludes" || item.kind === "answer-contains" || item.kind === "answer-excludes") && !bounded(item.value, 4000)) return null;
    if (item.kind === "command") {
      try { const args: unknown = JSON.parse(typeof item.value === "string" ? item.value : "[]"); if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return null; }
      catch { return null; }
    }
    checks.push({ id: item.id, kind: item.kind as EvaluationCheckDefinition["kind"], target: item.kind === "answer-contains" || item.kind === "answer-excludes" ? "answer" : item.target,
      ...(typeof item.value === "string" ? { value: item.value } : {}) });
  }
  if (new Set(checks.map((item) => item.id)).size !== checks.length) return null;
  return { name: value.name, skillRuleId: value.skillRuleId, codexModel: value.codexModel, claudeModel: value.claudeModel, projectPath: value.projectPath, task: value.task,
    expected: value.expected, prohibited: value.prohibited, checks, humanChecks: value.humanChecks as string[],
    timeoutSeconds: value.timeoutSeconds as number, writePolicy: value.writePolicy };
}

export function parseHumanReview(value: unknown): Omit<EvaluationHumanReview, "updatedAt"> & { groupId: string } | null {
  if (!record(value) || !keys(value, ["groupId", "host", "skillEnabled", "checkIndex", "status", "note", "evidence"])
    || !bounded(value.groupId, 200) || (value.host !== "codex" && value.host !== "claude-code")
    || typeof value.skillEnabled !== "boolean"
    || !Number.isSafeInteger(value.checkIndex) || (value.checkIndex as number) < 0
    || !["meets", "does-not-meet", "undetermined"].includes(String(value.status))
    || typeof value.note !== "string" || value.note.length > 4000 || typeof value.evidence !== "string" || value.evidence.length > 1000) return null;
  return { groupId: value.groupId, host: value.host, skillEnabled: value.skillEnabled, checkIndex: value.checkIndex as number,
    status: value.status as EvaluationHumanReview["status"], note: value.note, evidence: value.evidence };
}
