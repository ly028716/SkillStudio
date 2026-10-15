import {
  CONTRACT_SCHEMA_VERSION,
  type ApiEnvelope,
  type CapabilityFact,
  type CreateSyncPreviewRequest,
  type CreateRuleRequest,
  type HarnessReport,
  type RuleDetail,
  type RuleFormat,
  type WritableRuleFormat,
  type RuleRoot,
  type RuleRootSuggestion,
  type RuleScanIssue,
  type RuleScanResult,
  type RootSuggestionId,
  type RuleSummary,
  type RuleWriteConflict,
  type SyncPreview,
  type SyncRecord,
  type SyncSource,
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
const ruleFormats = new Set<RuleFormat>(["skill", "claude", "agents", "tool-rule"]);
const writableRuleFormats = new Set<WritableRuleFormat>(["skill", "claude", "agents"]);
const ruleToolStatuses = new Set<RuleSummary["toolStatus"]>(["known_path", "generic", "unknown"]);
const adapterStatuses = new Set<ToolAdapterCapabilityStatus>(["supported", "partial", "unknown", "unsupported"]);
const adapterCapabilityKeys = new Set<ToolAdapterCapabilityKey>(["discovery", "read", "write", "loadVerification"]);

export class ConnectorUnavailableError extends Error {
  constructor() {
    super("无法连接本地连接器");
    this.name = "ConnectorUnavailableError";
  }
}

export class SessionRestoreError extends Error {
  constructor(readonly reason: "unauthorized" | "unavailable") {
    super(reason === "unauthorized" ? "No active local session" : "Unable to restore the local session");
    this.name = "SessionRestoreError";
  }
}

export class PairingRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PairingRequestError";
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

export class SyncRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SyncRequestError";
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
    && value.fileName.length > 0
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
    && typeof value.path === "string"
    && (value.availability === undefined || value.availability === "available" || value.availability === "unavailable");
}

function isRuleScanIssue(value: unknown): value is RuleScanIssue {
  return isRecord(value)
    && value.schemaVersion === CONTRACT_SCHEMA_VERSION
    && typeof value.code === "string"
    && typeof value.message === "string"
    && (value.relativePath === undefined || typeof value.relativePath === "string");
}

function isRuleScanResult(value: unknown): value is RuleScanResult {
  return isRecord(value)
    && isRuleRoot(value.root)
    && Array.isArray(value.rules) && value.rules.every(isRuleSummary)
    && Array.isArray(value.issues) && value.issues.every(isRuleScanIssue);
}

function isRuleRootSuggestion(value: unknown): value is RuleRootSuggestion {
  return isRecord(value)
    && value.schemaVersion === CONTRACT_SCHEMA_VERSION
    && ((value.id === "claude-config" && value.host === "claude-code")
      || ((value.id === "codex-config" || value.id === "agent-skills") && value.host === "codex")
      || (value.id === "trae-user-rules" && value.host === "trae")
      || (value.id === "workbuddy-config" && value.host === "workbuddy")
      || (value.id === "deepseek-harness-config" && value.host === "deepseek-harness"))
    && typeof value.path === "string" && value.path.length > 0
    && typeof value.purpose === "string"
    && typeof value.available === "boolean";
}

function isSyncSource(value: unknown): value is SyncSource {
  return isRecord(value) && typeof value.id === "string" && typeof value.rootId === "string"
    && typeof value.path === "string" && typeof value.format === "string" && ruleFormats.has(value.format as RuleFormat)
    && typeof value.version === "string" && typeof value.title === "string";
}

function isSyncPreview(value: unknown): value is SyncPreview {
  if (!isRecord(value) || !isRecord(value.target)) return false;
  const target = value.target;
  return value.schemaVersion === CONTRACT_SCHEMA_VERSION && typeof value.previewId === "string"
    && typeof value.expiresAt === "string" && Number.isFinite(Date.parse(value.expiresAt)) && isSyncSource(value.source)
    && typeof target.rootId === "string" && typeof target.directory === "string"
    && typeof target.relativePath === "string" && typeof target.absolutePath === "string"
    && typeof target.format === "string" && writableRuleFormats.has(target.format as WritableRuleFormat)
    && (target.state === "missing" || target.state === "existing" || target.state === "unchanged")
    && (target.contentVersion === null || typeof target.contentVersion === "string")
    && (target.currentContent === null || typeof target.currentContent === "string")
    && typeof value.content === "string" && typeof value.canConfirm === "boolean"
    && Array.isArray(value.warnings) && value.warnings.every((warning: unknown) => isRecord(warning)
      && (warning.kind === "host_semantics" || warning.kind === "unmapped_field" || warning.kind === "blocking")
      && typeof warning.message === "string" && (warning.field === undefined || typeof warning.field === "string"));
}

const syncStatuses = new Set<SyncRecord["status"]>(["created", "updated", "unchanged", "conflict", "failed"]);
function isSyncRecord(value: unknown): value is SyncRecord {
  if (!isRecord(value) || !isRecord(value.target)) return false;
  return typeof value.id === "string" && typeof value.time === "string" && isSyncSource(value.source)
    && typeof value.target.rootId === "string" && typeof value.target.relativePath === "string"
    && typeof value.target.format === "string" && writableRuleFormats.has(value.target.format as WritableRuleFormat)
    && typeof value.status === "string" && syncStatuses.has(value.status as SyncRecord["status"])
    && (value.errorCode === undefined || typeof value.errorCode === "string")
    && (value.reason === undefined || typeof value.reason === "string");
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

async function getRuleData<T>(fetchImpl: typeof fetch, baseUrl: string, path: string, validator: (value: unknown) => value is T): Promise<T> {
  try {
    const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}${path}`, {
      credentials: resolveConnectorBaseUrl(baseUrl) ? "include" : "same-origin",
      headers: {
        Accept: "application/json",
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
  getRootSuggestions(bootstrapToken: string): Promise<RuleRootSuggestion[]>;
  bootstrap(bootstrapToken: string, roots: string[], suggestionIds?: RootSuggestionId[]): Promise<RuleRoot[]>;
  restoreSession(): Promise<RuleRoot[]>;
  getRoots(): RuleRoot[];
  getRules(options?: GetRulesOptions): Promise<RuleSummary[]>;
  addRoot(rootPath: string): Promise<RuleScanResult>;
  revokeRoot(rootId: string): Promise<void>;
  scanRoot(rootId: string): Promise<RuleScanResult>;
  getRule(id: string): Promise<RuleDetail>;
  createRule(request: CreateRuleRequest): Promise<RuleDetail>;
  updateRule(id: string, request: UpdateRuleRequest): Promise<RuleDetail>;
  createSyncPreview(request: CreateSyncPreviewRequest): Promise<SyncPreview>;
  confirmSync(previewId: string): Promise<SyncRecord>;
  getSyncRecords(): Promise<SyncRecord[]>;
}

function rulePath(options: GetRulesOptions = {}): string {
  const searchParams = new URLSearchParams();
  if (options.q !== undefined) searchParams.set("q", options.q);
  if (options.format !== undefined) searchParams.set("format", options.format);
  return searchParams.size === 0 ? "/api/rules" : `/api/rules?${searchParams.toString()}`;
}

export function createConnectorSessionClient(fetchImpl: typeof fetch, baseUrl: string): ConnectorSessionClient {
  let authorizedRoots: RuleRoot[] = [];
  let sessionGeneration = 0;

  async function writeRule<T>(path: string, method: "POST" | "PUT", body: unknown): Promise<T> {
    try {
      const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}${path}`, {
        method,
        credentials: resolveConnectorBaseUrl(baseUrl) ? "include" : "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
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

  async function syncData<T>(path: string, validator: (value: unknown) => value is T, body?: unknown, method: "GET" | "POST" | "DELETE" = body === undefined ? "GET" : "POST"): Promise<T> {
    try {
      const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}${path}`, {
        method,
        credentials: resolveConnectorBaseUrl(baseUrl) ? "include" : "same-origin",
        headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const payload: unknown = await response.json();
      if (!response.ok && isRecord(payload) && typeof payload.code === "string" && typeof payload.message === "string") {
        throw new SyncRequestError(payload.code, payload.message);
      }
      if (!response.ok || !isEnvelope(payload) || !validator(payload.data)) throw new ConnectorUnavailableError();
      return payload.data;
    } catch (error) {
      if (error instanceof SyncRequestError || error instanceof ConnectorUnavailableError) throw error;
      throw new ConnectorUnavailableError();
    }
  }

  return {
    async getRootSuggestions(bootstrapToken) {
      try {
        const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}/api/root-suggestions`, {
          method: "POST",
          credentials: resolveConnectorBaseUrl(baseUrl) ? "include" : "same-origin",
          headers: { Accept: "application/json", Authorization: `Bearer ${bootstrapToken}` },
        });
        if (!response.ok) throw new ConnectorUnavailableError();
        const envelope: unknown = await response.json();
        if (!isEnvelope(envelope) || !Array.isArray(envelope.data) || !envelope.data.every(isRuleRootSuggestion)
          || new Set(envelope.data.map((suggestion) => suggestion.id)).size !== envelope.data.length) {
          throw new ConnectorUnavailableError();
        }
        return envelope.data;
      } catch (error) {
        if (error instanceof ConnectorUnavailableError) throw error;
        throw new ConnectorUnavailableError();
      }
    },
    async bootstrap(bootstrapToken, roots, suggestionIds) {
      const generation = ++sessionGeneration;
      try {
        const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}/api/bootstrap`, {
          method: "POST",
          credentials: resolveConnectorBaseUrl(baseUrl) ? "include" : "same-origin",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${bootstrapToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ roots, ...(suggestionIds === undefined ? {} : { suggestionIds }) }),
        });
        const envelope: unknown = await response.json();
        if (!response.ok && isRecord(envelope) && typeof envelope.code === "string" && typeof envelope.message === "string") {
          throw new PairingRequestError(envelope.code, envelope.message);
        }
        if (!response.ok) throw new ConnectorUnavailableError();
        if (!isEnvelope(envelope) || !isRecord(envelope.data) || !Array.isArray(envelope.data.roots) || !envelope.data.roots.every(isRuleRoot)) {
          throw new ConnectorUnavailableError();
        }
        if (generation === sessionGeneration) authorizedRoots = envelope.data.roots.map((root) => ({ ...root, availability: "available" }));
        return [...authorizedRoots];
      } catch (error) {
        if (error instanceof ConnectorUnavailableError || error instanceof PairingRequestError) throw error;
        throw new ConnectorUnavailableError();
      }
    },
    getRoots() {
      return authorizedRoots.map((root) => ({ ...root }));
    },
    async restoreSession() {
      const generation = ++sessionGeneration;
      try {
        const response = await fetchImpl(`${resolveConnectorBaseUrl(baseUrl)}/api/session`, {
          credentials: resolveConnectorBaseUrl(baseUrl) ? "include" : "same-origin",
          headers: { Accept: "application/json" },
        });
        if (response.status === 401) {
          if (generation === sessionGeneration) authorizedRoots = [];
          throw new SessionRestoreError("unauthorized");
        }
        if (!response.ok) throw new SessionRestoreError("unavailable");
        const envelope: unknown = await response.json();
        if (!isEnvelope(envelope) || !isRecord(envelope.data) || !Array.isArray(envelope.data.roots)
          || !envelope.data.roots.every(isRuleRoot)) throw new SessionRestoreError("unavailable");
        if (generation === sessionGeneration) authorizedRoots = envelope.data.roots;
        return [...authorizedRoots];
      } catch (error) {
        if (error instanceof SessionRestoreError) throw error;
        throw new SessionRestoreError("unavailable");
      }
    },
    getRules(options = {}) {
      return getRuleData(fetchImpl, baseUrl, rulePath(options), (value): value is RuleSummary[] => Array.isArray(value) && value.every(isRuleSummary));
    },
    async addRoot(rootPath) {
      const result = await syncData("/api/roots", isRuleScanResult, { path: rootPath });
      const root = { ...result.root, availability: "available" as const };
      authorizedRoots = [...authorizedRoots.filter((item) => item.id !== root.id), root];
      return { ...result, root };
    },
    async revokeRoot(rootId) {
      const isRevocation = (value: unknown): value is { rootId: string } => isRecord(value) && value.rootId === rootId;
      await syncData(`/api/roots/${encodeURIComponent(rootId)}`, isRevocation, undefined, "DELETE");
      authorizedRoots = authorizedRoots.filter((root) => root.id !== rootId);
    },
    scanRoot(rootId) {
      return syncData(`/api/roots/${encodeURIComponent(rootId)}/scan`, isRuleScanResult, undefined, "POST");
    },
    getRule(id) {
      return getRuleData(fetchImpl, baseUrl, `/api/rules/${encodeURIComponent(id)}`, isRuleDetail);
    },
    createRule(request) {
      return writeRule<RuleDetail>("/api/rules", "POST", request);
    },
    updateRule(id, request) {
      return writeRule<RuleDetail>(`/api/rules/${encodeURIComponent(id)}/content`, "PUT", request);
    },
    createSyncPreview(request) {
      return syncData("/api/sync/previews", isSyncPreview, request);
    },
    confirmSync(previewId) {
      return syncData(`/api/sync/previews/${encodeURIComponent(previewId)}/confirm`, isSyncRecord, { previewId });
    },
    getSyncRecords() {
      return syncData("/api/sync/records", (value): value is SyncRecord[] => Array.isArray(value) && value.every(isSyncRecord));
    },
  };
}

function isRuleWriteConflict(value: unknown): value is RuleWriteConflict {
  return isRecord(value)
    && typeof value.contentVersion === "string"
    && typeof value.content === "string";
}
