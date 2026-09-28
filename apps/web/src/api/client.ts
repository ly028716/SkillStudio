import {
  CONTRACT_SCHEMA_VERSION,
  type ApiEnvelope,
  type CapabilityFact,
  type HarnessReport,
  type RuleDetail,
  type RuleFormat,
  type RuleSummary,
} from "@skillstudio/contracts";

const harnessKinds = new Set<HarnessReport["kind"]>(["codex", "hermes", "deepseek"]);
const factKeys = new Set<CapabilityFact["key"]>([
  "installation",
  "version",
  "execution",
  "skillDiscovery",
]);
const factStatuses = new Set<CapabilityFact["status"]>([
  "ready",
  "blocked",
  "not_installed",
  "unknown",
  "unsupported",
]);
const ruleFormats = new Set<RuleFormat>(["skill", "claude", "agents"]);
const ruleFileNames = new Set<RuleSummary["fileName"]>(["SKILL.md", "CLAUDE.md", "AGENTS.md"]);
const ruleToolStatuses = new Set<RuleSummary["toolStatus"]>(["known_path", "generic", "unknown"]);

export class ConnectorUnavailableError extends Error {
  constructor() {
    super("无法连接本地连接器");
    this.name = "ConnectorUnavailableError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCapabilityFact(value: unknown): value is CapabilityFact {
  return isRecord(value)
    && typeof value.key === "string"
    && factKeys.has(value.key as CapabilityFact["key"])
    && typeof value.status === "string"
    && factStatuses.has(value.status as CapabilityFact["status"])
    && typeof value.summary === "string"
    && isStringArray(value.evidence)
    && typeof value.checkedAt === "string";
}

function isHarnessReport(value: unknown): value is HarnessReport {
  return isRecord(value)
    && value.schemaVersion === CONTRACT_SCHEMA_VERSION
    && typeof value.kind === "string"
    && harnessKinds.has(value.kind as HarnessReport["kind"])
    && typeof value.displayName === "string"
    && (typeof value.executablePath === "string" || value.executablePath === null)
    && (typeof value.detectedVersion === "string" || value.detectedVersion === null)
    && Array.isArray(value.facts)
    && value.facts.every(isCapabilityFact);
}

function isRuleSummary(value: unknown): value is RuleSummary {
  return isRecord(value)
    && value.schemaVersion === CONTRACT_SCHEMA_VERSION
    && typeof value.id === "string"
    && typeof value.rootId === "string"
    && typeof value.relativePath === "string"
    && typeof value.fileName === "string"
    && ruleFileNames.has(value.fileName as RuleSummary["fileName"])
    && typeof value.format === "string"
    && ruleFormats.has(value.format as RuleFormat)
    && typeof value.title === "string"
    && typeof value.summary === "string"
    && typeof value.contentVersion === "string"
    && typeof value.toolStatus === "string"
    && ruleToolStatuses.has(value.toolStatus as RuleSummary["toolStatus"])
    && !("content" in value);
}

function isRuleDetail(value: unknown): value is RuleDetail {
  if (!isRecord(value) || typeof value.content !== "string") return false;
  const { content: _content, ...summary } = value;
  return isRuleSummary(summary);
}

function isEnvelope(value: unknown): value is ApiEnvelope<unknown> {
  return isRecord(value)
    && value.schemaVersion === CONTRACT_SCHEMA_VERSION
    && typeof value.requestId === "string"
    && "data" in value;
}

export function resolveConnectorBaseUrl(value: string | undefined): string {
  if (value === undefined || value === "") {
    return "";
  }

  try {
    const url = new URL(value);
    if (
      url.protocol !== "http:"
      || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
      || url.username !== ""
      || url.password !== ""
    ) {
      throw new ConnectorUnavailableError();
    }

    return url.origin;
  } catch (error) {
    if (error instanceof ConnectorUnavailableError) {
      throw error;
    }

    throw new ConnectorUnavailableError();
  }
}

export async function getHarnessReports(
  fetchImpl: typeof fetch,
  baseUrl: string,
): Promise<HarnessReport[]> {
  try {
    const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}/api/harnesses`, {
      headers: { Accept: "application/json" },
    });

    if (!response.ok) {
      throw new ConnectorUnavailableError();
    }

    const envelope: unknown = await response.json();
    if (!isEnvelope(envelope) || !Array.isArray(envelope.data) || !envelope.data.every(isHarnessReport)) {
      throw new ConnectorUnavailableError();
    }

    return envelope.data;
  } catch (error) {
    if (error instanceof ConnectorUnavailableError) {
      throw error;
    }

    throw new ConnectorUnavailableError();
  }
}

export interface GetRulesOptions {
  q?: string;
  format?: RuleFormat;
}

async function getRuleData<T>(fetchImpl: typeof fetch, baseUrl: string, path: string, validator: (value: unknown) => value is T): Promise<T> {
  try {
    const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}${path}`, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new ConnectorUnavailableError();
    const envelope: unknown = await response.json();
    if (!isEnvelope(envelope) || !validator(envelope.data)) throw new ConnectorUnavailableError();
    return envelope.data;
  } catch (error) {
    if (error instanceof ConnectorUnavailableError) throw error;
    throw new ConnectorUnavailableError();
  }
}

export function getRules(fetchImpl: typeof fetch, baseUrl: string, options: GetRulesOptions = {}): Promise<RuleSummary[]> {
  const searchParams = new URLSearchParams();
  if (options.q !== undefined) searchParams.set("q", options.q);
  if (options.format !== undefined) searchParams.set("format", options.format);
  const query = searchParams.size === 0 ? "" : `?${searchParams.toString()}`;
  return getRuleData(fetchImpl, baseUrl, `/api/rules${query}`, (value): value is RuleSummary[] => Array.isArray(value) && value.every(isRuleSummary));
}

export function getRule(fetchImpl: typeof fetch, baseUrl: string, id: string): Promise<RuleDetail> {
  return getRuleData(fetchImpl, baseUrl, `/api/rules/${encodeURIComponent(id)}`, isRuleDetail);
}
