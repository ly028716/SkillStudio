import {
  CONTRACT_SCHEMA_VERSION,
  type ApiEnvelope,
  type CapabilityFact,
  type CreateRuleRequest,
  type HarnessReport,
  type RuleDetail,
  type RuleFormat,
  type RuleRoot,
  type RuleSummary,
  type RuleWriteConflict,
  type ToolAdapterCapability,
  type ToolAdapterCapabilityKey,
  type ToolAdapterCapabilityStatus,
  type ToolAdapterLocation,
  type ToolAdapterReport,
  type ToolAdapterEvidence,
  type UpdateRuleRequest,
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
const adapterStatuses = new Set<ToolAdapterCapabilityStatus>(["supported", "partial", "unknown", "unsupported"]);
const adapterCapabilityKeys = new Set<ToolAdapterCapabilityKey>(["discovery", "read", "write", "loadVerification"]);

export class ConnectorUnavailableError extends Error {
  constructor() {
    super("无法连接本地连接器");
    this.name = "ConnectorUnavailableError";
  }
}

export class RuleWriteConflictError extends Error {
  constructor(readonly current: RuleWriteConflict) {
    super("磁盘规则已变化，草稿已保留。请重新载入磁盘内容或复制草稿。");
    this.name = "RuleWriteConflictError";
  }
}

export class RuleWriteRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "RuleWriteRequestError";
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

function isToolAdapterEvidence(value: unknown): value is ToolAdapterEvidence {
  return isRecord(value)
    && (value.kind === "official_documentation" || value.kind === "implementation" || value.kind === "manual")
    && typeof value.claim === "string"
    && typeof value.source === "string"
    && (value.url === undefined || (typeof value.url === "string" && /^https:\/\//.test(value.url)));
}

function isToolAdapterCapability(value: unknown): value is ToolAdapterCapability {
  return isRecord(value)
    && typeof value.key === "string"
    && adapterCapabilityKeys.has(value.key as ToolAdapterCapabilityKey)
    && typeof value.status === "string"
    && adapterStatuses.has(value.status as ToolAdapterCapabilityStatus)
    && typeof value.summary === "string"
    && Array.isArray(value.evidence)
    && value.evidence.every(isToolAdapterEvidence);
}

function isToolAdapterLocation(value: unknown): value is ToolAdapterLocation {
  return isRecord(value)
    && (value.scope === "repository" || value.scope === "user" || value.scope === "system" || value.scope === "not_configured")
    && typeof value.pattern === "string"
    && typeof value.purpose === "string";
}

function isToolAdapterReport(value: unknown): value is ToolAdapterReport {
  return isRecord(value)
    && value.schemaVersion === CONTRACT_SCHEMA_VERSION
    && typeof value.id === "string"
    && typeof value.displayName === "string"
    && typeof value.summary === "string"
    && typeof value.status === "string"
    && adapterStatuses.has(value.status as ToolAdapterCapabilityStatus)
    && Array.isArray(value.supportedFormats)
    && value.supportedFormats.every((format) => typeof format === "string" && ruleFormats.has(format as RuleFormat))
    && Array.isArray(value.locations)
    && value.locations.every(isToolAdapterLocation)
    && Array.isArray(value.capabilities)
    && value.capabilities.every(isToolAdapterCapability);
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

function isRuleRoot(value: unknown): value is RuleRoot {
  return isRecord(value)
    && value.schemaVersion === CONTRACT_SCHEMA_VERSION
    && typeof value.id === "string"
    && typeof value.path === "string";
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

export async function getToolAdapters(fetchImpl: typeof fetch, baseUrl: string): Promise<ToolAdapterReport[]> {
  try {
    const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}/api/adapters`, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new ConnectorUnavailableError();
    const envelope: unknown = await response.json();
    if (!isEnvelope(envelope) || !Array.isArray(envelope.data) || !envelope.data.every(isToolAdapterReport)) {
      throw new ConnectorUnavailableError();
    }
    return envelope.data;
  } catch (error) {
    if (error instanceof ConnectorUnavailableError) throw error;
    throw new ConnectorUnavailableError();
  }
}

export interface GetRulesOptions {
  q?: string;
  format?: RuleFormat;
}

async function getRuleData<T>(fetchImpl: typeof fetch, baseUrl: string, path: string, validator: (value: unknown) => value is T, sessionToken?: string): Promise<T> {
  try {
    const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}${path}`, {
      headers: {
        Accept: "application/json",
        ...(sessionToken === undefined ? {} : { Authorization: `Bearer ${sessionToken}` }),
      },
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

export interface ConnectorSessionClient {
  bootstrap(bootstrapToken: string, roots: string[]): Promise<RuleRoot[]>;
  getRoots(): RuleRoot[];
  getRules(options?: GetRulesOptions): Promise<RuleSummary[]>;
  getRule(id: string): Promise<RuleDetail>;
  createRule(request: CreateRuleRequest): Promise<RuleDetail>;
  updateRule(id: string, request: UpdateRuleRequest): Promise<RuleDetail>;
}

function rulePath(options: GetRulesOptions = {}): string {
  const searchParams = new URLSearchParams();
  if (options.q !== undefined) searchParams.set("q", options.q);
  if (options.format !== undefined) searchParams.set("format", options.format);
  return searchParams.size === 0 ? "/api/rules" : `/api/rules?${searchParams.toString()}`;
}

export function createConnectorSessionClient(fetchImpl: typeof fetch, baseUrl: string): ConnectorSessionClient {
  let sessionToken: string | undefined;
  let authorizedRoots: RuleRoot[] = [];

  async function writeRule<T>(path: string, method: "POST" | "PUT", body: unknown): Promise<T> {
    try {
      const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(sessionToken === undefined ? {} : { Authorization: `Bearer ${sessionToken}` }),
        },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json();
      if (response.status === 409 && isRecord(payload) && payload.code === "CONFLICT" && isRuleWriteConflict(payload.current)) {
        throw new RuleWriteConflictError(payload.current);
      }
      if (!response.ok && isRecord(payload) && typeof payload.code === "string" && typeof payload.message === "string") {
        throw new RuleWriteRequestError(payload.code, payload.message);
      }
      if (!response.ok || !isEnvelope(payload) || !isRuleDetail(payload.data)) throw new ConnectorUnavailableError();
      return payload.data as T;
    } catch (error) {
      if (error instanceof ConnectorUnavailableError || error instanceof RuleWriteConflictError || error instanceof RuleWriteRequestError) throw error;
      throw new ConnectorUnavailableError();
    }
  }

  return {
    async bootstrap(bootstrapToken, roots) {
      try {
        const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}/api/bootstrap`, {
          method: "POST",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${bootstrapToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ roots }),
        });
        if (!response.ok) throw new ConnectorUnavailableError();
        const envelope: unknown = await response.json();
        if (!isEnvelope(envelope) || !isRecord(envelope.data) || typeof envelope.data.sessionToken !== "string" || !Array.isArray(envelope.data.roots) || !envelope.data.roots.every(isRuleRoot)) {
          throw new ConnectorUnavailableError();
        }
        sessionToken = envelope.data.sessionToken;
        authorizedRoots = envelope.data.roots;
        return [...authorizedRoots];
      } catch (error) {
        if (error instanceof ConnectorUnavailableError) throw error;
        throw new ConnectorUnavailableError();
      }
    },
    getRoots() {
      return authorizedRoots.map((root) => ({ ...root }));
    },
    getRules(options = {}) {
      return getRuleData(fetchImpl, baseUrl, rulePath(options), (value): value is RuleSummary[] => Array.isArray(value) && value.every(isRuleSummary), sessionToken);
    },
    getRule(id) {
      return getRuleData(fetchImpl, baseUrl, `/api/rules/${encodeURIComponent(id)}`, isRuleDetail, sessionToken);
    },
    createRule(request) {
      return writeRule<RuleDetail>("/api/rules", "POST", request);
    },
    updateRule(id, request) {
      return writeRule<RuleDetail>(`/api/rules/${encodeURIComponent(id)}/content`, "PUT", request);
    },
  };
}

function isRuleWriteConflict(value: unknown): value is RuleWriteConflict {
  return isRecord(value)
    && typeof value.contentVersion === "string"
    && typeof value.content === "string";
}
