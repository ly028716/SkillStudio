export const CONTRACT_SCHEMA_VERSION = "2026-09-10" as const;
export const MAX_RULE_BYTES = 1024 * 1024;

export type HarnessKind = "codex" | "hermes" | "deepseek";

/** The supported on-disk rule document formats for the current MVP foundation. */
export type RuleFormat = "skill" | "claude" | "agents" | "tool-rule";
/** Formats this client can safely author with the current fixed-filename writers. */
export type WritableRuleFormat = Exclude<RuleFormat, "tool-rule">;

/** How confidently the owning tool associates this document with a known path. */
export type RuleToolStatus = "known_path" | "generic" | "unknown";

export type ToolAdapterCapabilityStatus = "supported" | "partial" | "unknown" | "unsupported";
export type ToolAdapterCapabilityKey = "discovery" | "read" | "write" | "loadVerification";

export type RootSuggestionId = "claude-config" | "codex-config" | "agent-skills" | "trae-user-rules" | "workbuddy-config" | "deepseek-harness-config";

export interface RuleRootSuggestion {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: RootSuggestionId;
  host: "claude-code" | "codex" | "trae" | "workbuddy" | "deepseek-harness";
  path: string;
  purpose: string;
  available: boolean;
}

export type RuleRootSuggestionPath = Pick<RuleRootSuggestion, "id" | "host" | "path" | "purpose">;

export interface ToolAdapterEvidence {
  kind: "official_documentation" | "implementation" | "manual";
  claim: string;
  source: string;
  url?: string;
}

export interface ToolAdapterCapability {
  key: ToolAdapterCapabilityKey;
  status: ToolAdapterCapabilityStatus;
  summary: string;
  evidence: ToolAdapterEvidence[];
}

export interface ToolAdapterLocation {
  scope: "repository" | "user" | "system" | "not_configured";
  pattern: string;
  purpose: string;
}

export interface ToolAdapterReport {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  displayName: string;
  summary: string;
  status: ToolAdapterCapabilityStatus;
  supportedFormats: RuleFormat[];
  locations: ToolAdapterLocation[];
  capabilities: ToolAdapterCapability[];
}

export interface CreateRuleRequest {
  rootId: string;
  relativeDirectory: string;
  format: WritableRuleFormat;
  content: string;
}

export interface UpdateRuleRequest {
  content: string;
  baseVersion: string;
}

export interface RuleWriteConflict {
  contentVersion: string;
  content: string;
}

export interface RuleRoot {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  path: string;
  availability?: "available" | "unavailable";
}

export interface RuleSummary {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  rootId: string;
  relativePath: string;
  fileName: string;
  format: RuleFormat;
  title: string;
  summary: string;
  contentVersion: string;
  toolStatus: RuleToolStatus;
  content?: never;
}

/** Full document content is intentionally only returned by the rule detail API. */
export type RuleDetail = Omit<RuleSummary, "content"> & {
  content: string;
};

export type EvaluationHost = "codex" | "claude-code";
export type EvaluationInvocationMode = "explicit" | "auto";
export type EvaluationTriggerOutcome = "hit" | "missed" | "false-positive" | "correct-ignore" | "partial" | "unknown";
export type EvaluationCheckKind = "file-exists" | "file-unchanged" | "text-contains" | "text-excludes" | "answer-contains" | "answer-excludes" | "command";
export type EvaluationExecutionStatus = "queued" | "running" | "succeeded" | "failed" | "timed-out" | "canceled" | "interrupted" | "blocked";
export type EvaluationCheckStatus = "passed" | "failed" | "unknown";
export type EvaluationReviewStatus = "meets" | "does-not-meet" | "undetermined";

export interface EvaluationTriggerAssessment {
  mode: EvaluationInvocationMode;
  expected: boolean;
  observedCount: number;
  totalSkillRuns: number;
  outcome: EvaluationTriggerOutcome;
  summary: string;
}

export interface EvaluationHostStats {
  trials: number;
  comparableTrials: number;
  baselineSuccessRate: number | null;
  skillSuccessRate: number | null;
  skillPassAtK: boolean | null;
  skillPassAllK: boolean | null;
  avgBaselineDurationMs: number | null;
  avgSkillDurationMs: number | null;
  avgBaselineTokens: number | null;
  avgSkillTokens: number | null;
}

export interface EvaluationUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
}

export interface EvaluationFileDiff {
  path: string;
  status: "added" | "modified" | "deleted" | "binary" | "oversized";
  diff: string;
}

export interface EvaluationCheckDefinition { id: string; kind: EvaluationCheckKind; target: string; value?: string }
export interface EvaluationCaseInput {
  name: string;
  skillRuleId: string;
  hosts?: EvaluationHost[];
  codexModel: string;
  claudeModel: string;
  allowBash?: boolean;
  invocationMode?: EvaluationInvocationMode;
  expectTrigger?: boolean;
  trials?: number;
  projectPath: string;
  task: string;
  expected: string;
  prohibited: string;
  checks: EvaluationCheckDefinition[];
  humanChecks: string[];
  timeoutSeconds: number;
  writePolicy: "read-only" | "workspace-write";
}
export interface EvaluationCaseRevision extends EvaluationCaseInput {
  id: string;
  revision: number;
  ownerSessionId: string;
  createdAt: string;
  updatedAt: string;
}
export interface EvaluationPreflightFact { status: "ready" | "blocked" | "unknown"; message: string; evidence?: string }
export interface EvaluationHostPreflight {
  host: EvaluationHost;
  version: string | null;
  facts: EvaluationPreflightFact[];
  ready: boolean;
}
export interface EvaluationPreflight {
  preparedId: string;
  caseId: string;
  caseRevision: number;
  skillDigest: string;
  fixtureDigest: string;
  hosts: EvaluationHostPreflight[];
  ready: boolean;
  preparedAt: string;
}
export interface EvaluationCheckResult {
  checkId: string;
  status: EvaluationCheckStatus;
  evidence: string;
}
export interface EvaluationExecution {
  id: string;
  host: EvaluationHost;
  skillEnabled: boolean;
  trialIndex?: number;
  status: EvaluationExecutionStatus;
  startedAt: string | null;
  finishedAt: string | null;
  hostVersion: string;
  modelId: string;
  configuration: string;
  workDirectory: string;
  stdoutPath: string;
  stderrPath: string;
  finalAnswer: string;
  exitCode: number | null;
  loadEvidence: "observed" | "not-observed" | "unknown";
  changedFiles: string[];
  checks: EvaluationCheckResult[];
  error: string | null;
  durationMs?: number | null;
  usage?: EvaluationUsage | null;
}
export interface EvaluationHumanReview {
  host: EvaluationHost;
  skillEnabled: boolean;
  trialIndex?: number;
  checkIndex: number;
  status: EvaluationReviewStatus;
  note: string;
  evidence: string;
  updatedAt: string;
}
export interface EvaluationRunGroup {
  id: string;
  ownerSessionId: string;
  caseId: string;
  caseRevision: number;
  caseSnapshot: EvaluationCaseRevision;
  skillDigest: string;
  fixtureDigest: string;
  skillSnapshotPath: string;
  fixtureSnapshotPath: string;
  createdAt: string;
  completedAt: string | null;
  status: "queued" | "running" | "completed" | "canceled" | "interrupted";
  executions: EvaluationExecution[];
  reviews: EvaluationHumanReview[];
}
export type EvaluationComparisonJudgment = "improved" | "regressed" | "no-improvement" | "insufficient-evidence" | "invalid-comparison";
export interface EvaluationCheckComparison {
  checkId: string;
  baseline: string;
  skill: string;
  judgment: EvaluationComparisonJudgment;
  baselinePassed?: number;
  skillPassed?: number;
  comparableTrials?: number;
}
export interface EvaluationHostComparison {
  host: EvaluationHost;
  comparable: boolean;
  reason: string;
  checks: EvaluationCheckComparison[];
  triggerAssessment?: EvaluationTriggerAssessment;
  stats?: EvaluationHostStats;
}

export interface RuleScanIssue {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  code: string;
  message: string;
  relativePath?: string;
}

export interface RuleScanResult {
  root: RuleRoot;
  rules: RuleSummary[];
  issues: RuleScanIssue[];
}

export interface SkillMetadata {
  name: string;
  description: string;
}

export interface CreateSyncPreviewRequest {
  sourceRuleId: string;
  sourceVersion: string;
  targetRootId: string;
  targetDirectory: string;
  targetFormat: WritableRuleFormat;
  skillMetadata?: SkillMetadata;
}

export interface ConversionWarning {
  kind: "host_semantics" | "unmapped_field" | "blocking";
  message: string;
  field?: string;
}

export interface SyncSource {
  id: string;
  rootId: string;
  path: string;
  format: RuleFormat;
  version: string;
  title: string;
}

export interface SyncPreview {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  previewId: string;
  expiresAt: string;
  source: SyncSource;
  target: {
    rootId: string;
    directory: string;
    relativePath: string;
    absolutePath: string;
    format: WritableRuleFormat;
    state: "missing" | "existing" | "unchanged";
    contentVersion: string | null;
    currentContent: string | null;
  };
  content: string;
  warnings: ConversionWarning[];
  canConfirm: boolean;
}

export interface SyncRecord {
  id: string;
  time: string;
  source: SyncSource;
  target: {
    rootId: string;
    relativePath: string;
    format: WritableRuleFormat;
  };
  status: "created" | "updated" | "unchanged" | "conflict" | "failed";
  errorCode?: string;
  reason?: string;
}

export type FactStatus =
  | "ready"
  | "blocked"
  | "not_installed"
  | "unknown"
  | "unsupported";

export interface CapabilityFact {
  key: "installation" | "version" | "execution" | "skillDiscovery";
  status: FactStatus;
  summary: string;
  evidence: string[];
  checkedAt: string;
}

export interface HarnessReport {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  kind: HarnessKind;
  displayName: string;
  executablePath: string | null;
  detectedVersion: string | null;
  facts: CapabilityFact[];
}

export interface ApiEnvelope<T> {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  requestId: string;
  data: T;
}

export interface ApiError {
  code: "CONNECTOR_UNAVAILABLE" | "INVALID_REQUEST" | "NOT_FOUND" | "INTERNAL"
    | "UNAUTHORIZED" | "CONFLICT" | "ALREADY_EXISTS" | "PATH_OUTSIDE_ROOT" | "LIMIT_EXCEEDED" | "READ_ONLY";
  message: string;
  requestId: string;
  current?: RuleWriteConflict;
}

export interface HarnessDiscoveryPort {
  find(command: string): Promise<string | null>;
  version(commandPath: string): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  isFile(path: string): Promise<boolean>;
  readText(path: string): Promise<string | null>;
  pythonVersion(): Promise<string | null>;
  now(): string;
}

export interface HarnessDiscoveryConfig {
  hermesSourceCheckout: string | null;
  deepseekSourceCheckout: string | null;
}

export function createEnvelope<T>(requestId: string, data: T): ApiEnvelope<T> {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    requestId,
    data,
  };
}
