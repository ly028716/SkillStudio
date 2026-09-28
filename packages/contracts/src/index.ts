export const CONTRACT_SCHEMA_VERSION = "2026-09-10" as const;

export type HarnessKind = "codex" | "hermes" | "deepseek";

/** The supported on-disk rule document formats for the first read-only release. */
export type RuleFormat = "skill" | "claude" | "agents";

/** How confidently the owning tool associates this document with a known path. */
export type RuleToolStatus = "known_path" | "generic" | "unknown";

export interface RuleRoot {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  path: string;
}

export interface RuleSummary {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  id: string;
  rootId: string;
  relativePath: string;
  fileName: "SKILL.md" | "CLAUDE.md" | "AGENTS.md";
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
  code: "CONNECTOR_UNAVAILABLE" | "INVALID_REQUEST" | "NOT_FOUND" | "INTERNAL";
  message: string;
  requestId: string;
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
