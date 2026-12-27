import path from "node:path";
import type { EvaluationCaseInput, EvaluationCheckDefinition, EvaluationHost, EvaluationHumanReview, EvaluationInvocationMode } from "@skillstudio/contracts";

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function keys(value: Record<string, unknown>, allowed: string[]): boolean { return Object.keys(value).every((key) => allowed.includes(key)); }
function bounded(value: unknown, max: number): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= max; }
function relative(value: string): boolean {
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) return false;
  const segments = value.split(/[\\/]/);
  return segments.every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\0"));
}

const VALID_HOSTS = new Set<EvaluationHost>(["codex", "claude-code"]);
const MODEL_PATTERN = /^[a-zA-Z0-9._:/-]+$/;

function validModelForSelection(value: unknown, selected: boolean): value is string {
  if (selected) return bounded(value, 120) && MODEL_PATTERN.test(value);
  return typeof value === "string" && value.length <= 120 && (value === "" || MODEL_PATTERN.test(value));
}

export function parseCaseInput(value: unknown): EvaluationCaseInput | null {
  if (!record(value) || !keys(value, [
    "name", "skillRuleId", "hosts", "codexModel", "claudeModel", "allowBash",
    "invocationMode", "expectTrigger", "trials",
    "projectPath", "task", "expected", "prohibited", "checks", "humanChecks", "timeoutSeconds", "writePolicy",
  ])) return null;
  let hosts: EvaluationHost[];
  if (value.hosts === undefined) {
    hosts = ["codex", "claude-code"];
  } else {
    if (!Array.isArray(value.hosts) || value.hosts.length < 1 || value.hosts.length > 2) return null;
    if (!value.hosts.every((item) => typeof item === "string" && VALID_HOSTS.has(item as EvaluationHost))) return null;
    if (new Set(value.hosts).size !== value.hosts.length) return null;
    hosts = value.hosts as EvaluationHost[];
  }
  if (value.allowBash !== undefined && typeof value.allowBash !== "boolean") return null;
  if (value.invocationMode !== undefined && value.invocationMode !== "explicit" && value.invocationMode !== "auto") return null;
  if (value.expectTrigger !== undefined && typeof value.expectTrigger !== "boolean") return null;
  if (value.trials !== undefined && (!Number.isSafeInteger(value.trials) || (value.trials as number) < 1 || (value.trials as number) > 10)) return null;
  const allowBash = value.allowBash ?? false;
  const invocationMode: EvaluationInvocationMode = value.invocationMode ?? "explicit";
  const expectTrigger = value.expectTrigger ?? true;
  const trials = (value.trials as number | undefined) ?? 1;
  const needsCodex = hosts.includes("codex");
  const needsClaude = hosts.includes("claude-code");
  if (!bounded(value.name, 120) || !bounded(value.skillRuleId, 200)
    || !validModelForSelection(value.codexModel, needsCodex)
    || !validModelForSelection(value.claudeModel, needsClaude)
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
  return {
    name: value.name,
    skillRuleId: value.skillRuleId,
    hosts,
    codexModel: value.codexModel,
    claudeModel: value.claudeModel,
    allowBash,
    invocationMode,
    expectTrigger,
    trials,
    projectPath: value.projectPath,
    task: value.task,
    expected: value.expected,
    prohibited: value.prohibited,
    checks,
    humanChecks: value.humanChecks as string[],
    timeoutSeconds: value.timeoutSeconds as number,
    writePolicy: value.writePolicy,
  };
}

export function parseHumanReview(value: unknown): Omit<EvaluationHumanReview, "updatedAt"> & { groupId: string } | null {
  if (!record(value) || !keys(value, ["groupId", "host", "skillEnabled", "trialIndex", "checkIndex", "status", "note", "evidence"])
    || !bounded(value.groupId, 200) || (value.host !== "codex" && value.host !== "claude-code")
    || typeof value.skillEnabled !== "boolean"
    || (value.trialIndex !== undefined && (!Number.isSafeInteger(value.trialIndex) || (value.trialIndex as number) < 1 || (value.trialIndex as number) > 10))
    || !Number.isSafeInteger(value.checkIndex) || (value.checkIndex as number) < 0
    || !["meets", "does-not-meet", "undetermined"].includes(String(value.status))
    || typeof value.note !== "string" || value.note.length > 4000 || typeof value.evidence !== "string" || value.evidence.length > 1000) return null;
  return {
    groupId: value.groupId,
    host: value.host,
    skillEnabled: value.skillEnabled,
    ...(value.trialIndex === undefined ? {} : { trialIndex: value.trialIndex as number }),
    checkIndex: value.checkIndex as number,
    status: value.status as EvaluationHumanReview["status"],
    note: value.note,
    evidence: value.evidence,
  };
}
