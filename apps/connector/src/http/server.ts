import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { CONTRACT_SCHEMA_VERSION, createEnvelope, type CreateRuleRequest, type CreateSyncPreviewRequest, type HarnessReport, type RuleFormat, type UpdateRuleRequest } from "@skillstudio/contracts";

import {
  createHarnessesService,
  type HarnessesService,
} from "../harnesses/service.js";
import { RuleSessionStore, SESSION_COOKIE_MAX_AGE_SECONDS, SESSION_COOKIE_NAME } from "../auth/sessions.js";
import { listToolAdapters } from "../adapters/registry.js";
import { RuleRepository, RuleRepositoryError } from "../rules/repository.js";
import { RuleSyncService, RuleSyncServiceError } from "../sync/service.js";
import { inspectRootSuggestions, resolveRootSuggestionPaths, type RootSuggestionCandidate } from "../rules/root-suggestions.js";
import type { RuleRootDiscoveryProfile } from "../rules/formats.js";
import { ConnectorStateStore, type ConnectorStateSnapshot } from "../state/store.js";
import { EvaluationService } from "../evaluation/service.js";
import { parseCaseInput, parseHumanReview } from "../evaluation/validation.js";

const LOOPBACK_ADDRESS = "127.0.0.1";
const JSON_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
} as const;

interface ConnectorServerOptions {
  port: number;
  host?: string;
  requestId?: () => string;
  discoverHarnesses?: () => Promise<HarnessReport[]>;
  harnesses?: HarnessesService;
  rules?: RuleRepository;
  sync?: RuleSyncService;
  isRuleSessionAuthorized?: (request: IncomingMessage) => boolean;
  isRuleRootAuthorized?: (request: IncomingMessage, rootId: string) => boolean;
  sessions?: RuleSessionStore;
  stateStore?: ConnectorStateStore;
  evaluation?: EvaluationService;
  bootstrapToken?: string;
  homeDirectory?: string;
  claudeConfigDirectory?: string;
  /** Test seam after candidate metadata inspection, before canonical deduplication. */
  afterCandidateInspectionForTests?: (candidatePath: string) => void | Promise<void>;
}

export interface ConnectorServer {
  listen(): Promise<number>;
  close(): Promise<void>;
  restore(): Promise<void>;
  address(): AddressInfo;
}

function writeJson(response: import("node:http").ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  response.writeHead(status, { ...JSON_HEADERS, ...extraHeaders });
  response.end(JSON.stringify(body));
}

function notFound(requestId: string): { code: "NOT_FOUND"; message: string; requestId: string } {
  return {
    code: "NOT_FOUND",
    message: "The requested endpoint was not found.",
    requestId,
  };
}

function invalidRuleQuery(requestId: string): { code: "INVALID_REQUEST"; message: string; requestId: string } {
  return { code: "INVALID_REQUEST", message: "The rule query is invalid.", requestId };
}

function unauthorized(requestId: string): { code: "UNAUTHORIZED"; message: string; requestId: string } {
  return { code: "UNAUTHORIZED", message: "A paired session is required.", requestId };
}

function parseRuleQuery(searchParams: URLSearchParams): { query?: string; format?: RuleFormat } | null {
  const supported = new Set(["q", "format"]);
  const seen = new Set<string>();
  for (const [key] of searchParams) {
    if (!supported.has(key) || seen.has(key)) return null;
    seen.add(key);
  }
  const query = searchParams.get("q");
  const format = searchParams.get("format");
  if (query !== null && query.length > 200) return null;
  if (format !== null && format !== "skill" && format !== "claude" && format !== "agents" && format !== "tool-rule") return null;
  return {
    ...(query === null ? {} : { query }),
    ...(format === null ? {} : { format }),
  };
}

function isBootstrapRequest(value: unknown): value is { roots: string[]; suggestionIds?: string[] } {
  return isRecord(value)
    && Object.keys(value).every((key) => key === "roots" || key === "suggestionIds")
    && Array.isArray(value.roots)
    && value.roots.every((root) => typeof root === "string" && root.trim() !== "" && path.isAbsolute(root.trim()))
    && (value.suggestionIds === undefined || (Array.isArray(value.suggestionIds)
      && value.suggestionIds.every((id) => typeof id === "string")))
    && value.roots.length + (Array.isArray(value.suggestionIds) ? value.suggestionIds.length : 0) > 0;
}

async function readJsonBody(request: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error("body too large");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCreateRuleRequest(value: unknown): CreateRuleRequest | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !["rootId", "relativeDirectory", "format", "content"].includes(key))) return null;
  if (typeof value.rootId !== "string" || typeof value.relativeDirectory !== "string" || typeof value.content !== "string") return null;
  if (value.format !== "skill" && value.format !== "claude" && value.format !== "agents") return null;
  return { rootId: value.rootId, relativeDirectory: value.relativeDirectory, format: value.format, content: value.content };
}

function parseUpdateRuleRequest(value: unknown): UpdateRuleRequest | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !["content", "baseVersion"].includes(key))) return null;
  if (typeof value.content !== "string" || typeof value.baseVersion !== "string") return null;
  return { content: value.content, baseVersion: value.baseVersion };
}

function parseSyncPreviewRequest(value: unknown): CreateSyncPreviewRequest | null {
  if (!isRecord(value) || Object.keys(value).some((key) => ![
    "sourceRuleId", "sourceVersion", "targetRootId", "targetDirectory", "targetFormat", "skillMetadata",
  ].includes(key))) return null;
  if (typeof value.sourceRuleId !== "string" || !value.sourceRuleId ||
    typeof value.sourceVersion !== "string" || !value.sourceVersion ||
    typeof value.targetRootId !== "string" || !value.targetRootId ||
    typeof value.targetDirectory !== "string" ||
    (value.targetFormat !== "skill" && value.targetFormat !== "claude" && value.targetFormat !== "agents")) return null;
  if (value.skillMetadata !== undefined && (!isRecord(value.skillMetadata) ||
    Object.keys(value.skillMetadata).some((key) => !["name", "description"].includes(key)) ||
    typeof value.skillMetadata.name !== "string" || typeof value.skillMetadata.description !== "string")) return null;
  return {
    sourceRuleId: value.sourceRuleId, sourceVersion: value.sourceVersion, targetRootId: value.targetRootId,
    targetDirectory: value.targetDirectory, targetFormat: value.targetFormat,
    ...(value.skillMetadata === undefined ? {} : {
      skillMetadata: { name: (value.skillMetadata as { name: string }).name,
        description: (value.skillMetadata as { description: string }).description },
    }),
  };
}

function parseSyncConfirmation(value: unknown): string | null {
  return isRecord(value) && Object.keys(value).length === 1 &&
    typeof value.previewId === "string" && value.previewId.length > 0 && value.previewId.length <= 200
    ? value.previewId : null;
}

const SYNC_ERROR_MESSAGES: Record<string, string> = {
  INVALID_REQUEST: "同步请求无效。", NOT_FOUND: "规则或预览不存在。", UNAUTHORIZED: "该会话未授权此规则根目录。",
  CONFLICT: "规则已变化，请重新预览。", PREVIEW_EXPIRED: "预览已过期，请重新预览。",
  LIMIT_EXCEEDED: "同步请求或规则超过大小限制。", ALREADY_EXISTS: "目标规则已存在，请重新预览。",
  PATH_OUTSIDE_ROOT: "目标路径不属于已授权规则根目录。", ROOT_UNAVAILABLE: "规则根目录不可用。",
  UNSUPPORTED_FILESYSTEM: "目标文件系统不支持安全同步写入。", FAILED: "同步失败，请重新预览后重试。",
};

function writeSyncError(response: import("node:http").ServerResponse, requestId: string, error: unknown): void {
  const code = error instanceof RuleSyncServiceError ? error.code : "FAILED";
  const status = code === "NOT_FOUND" ? 404
    : code === "PREVIEW_EXPIRED" ? 410
      : code === "UNAUTHORIZED" || code === "PATH_OUTSIDE_ROOT" ? 403
        : code === "CONFLICT" || code === "ALREADY_EXISTS" || code === "ROOT_UNAVAILABLE" ? 409
          : code === "LIMIT_EXCEEDED" ? 413
            : code === "UNSUPPORTED_FILESYSTEM" ? 422
              : code === "INVALID_REQUEST" ? 400 : 500;
  writeJson(response, status, { code, message: SYNC_ERROR_MESSAGES[code], requestId,
    ...(code === "CONFLICT" && error instanceof RuleSyncServiceError && error.currentVersion !== undefined
      ? { currentVersion: error.currentVersion } : {}) });
}

function writeRuleError(response: import("node:http").ServerResponse, requestId: string, error: unknown): void {
  if (!(error instanceof RuleRepositoryError)) {
    writeJson(response, 500, { code: "INTERNAL", message: "The connector could not write the rule.", requestId });
    return;
  }
  const status = error.code === "NOT_FOUND" ? 404
    : error.code === "CONFLICT" || error.code === "ALREADY_EXISTS" ? 409
      : error.code === "LIMIT_EXCEEDED" ? 413
        : error.code === "PATH_OUTSIDE_ROOT" ? 403
          : 400;
  writeJson(response, status, {
    code: error.code,
    message: error.message,
    requestId,
    ...(error.current === undefined ? {} : { current: error.current }),
  });
}

function parseAddRootRequest(value: unknown): string | null {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "path") || typeof value.path !== "string") return null;
  return value.path.trim() === "" ? null : value.path.trim();
}

function writeScanError(response: import("node:http").ServerResponse, requestId: string, error: unknown): void {
  if (!(error instanceof RuleRepositoryError)) {
    writeJson(response, 500, { code: "INTERNAL", message: "The connector could not scan the rule root.", requestId });
    return;
  }
  const status = error.code === "NOT_FOUND" ? 404
    : error.code === "PATH_OUTSIDE_ROOT" ? 403
      : error.code === "ROOT_UNAVAILABLE" ? 409
        : error.code === "INVALID_REQUEST" ? 400 : 500;
  writeJson(response, status, { code: error.code, message: error.message, requestId });
}

async function rollbackRoots(rules: RuleRepository, rootIds: string[]): Promise<void> {
  await Promise.allSettled(rootIds.map((id) => rules.removeRoot(id)));
}

const SUGGESTION_PROFILES: Record<RootSuggestionCandidate["id"], RuleRootDiscoveryProfile> = {
  "claude-config": "claude-user", "codex-config": "codex-user", "agent-skills": "agent-skills-user",
  "trae-user-rules": "trae-user", "workbuddy-config": "workbuddy-user", "deepseek-harness-config": "deepseek-harness-user",
};

async function addBootstrapRoots(
  rules: RuleRepository, paths: string[], suggestionIds: string[], suggestions: RootSuggestionCandidate[],
  afterCandidateInspection?: ConnectorServerOptions["afterCandidateInspectionForTests"],
  temporarilyUnavailableGrants: ConnectorStateSnapshot["roots"] = [],
): Promise<{ scans: Awaited<ReturnType<RuleRepository["addRoot"]>>[]; rootIds: string[]; addedRootIds: string[]; reboundRootIds: string[]; reactivatedGrantIds: string[] }> {
  if (new Set(suggestionIds).size !== suggestionIds.length) throw new Error("duplicate suggestion selection");
  const selected: RootSuggestionCandidate[] = [];
  for (const id of suggestionIds) {
    const candidate = suggestions.find((suggestion) => suggestion.id === id);
    if (candidate === undefined) throw new Error("unknown suggestion selection");
    selected.push(candidate);
  }
  const entries = [
    ...selected.map((candidate) => ({ path: candidate.path, profile: SUGGESTION_PROFILES[candidate.id], candidate })),
    ...paths.map((rootPath) => ({ path: rootPath.trim(), profile: "project" as const, candidate: undefined })),
  ];
  const addedRootIds: string[] = [];
  const reboundRootIds: string[] = [];
  const reactivatedGrantIds: string[] = [];
  try {
    const scans = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (entry.candidate !== undefined && !(await inspectRootSuggestions([entry.candidate]))[0]!.available) {
        throw new Error("suggestion unavailable");
      }
      if (entry.candidate !== undefined) await afterCandidateInspection?.(entry.path);
      // Unavailable manual paths still pass through the repository's validation.
      const canonical = await realpath(entry.path).catch(() => entry.path);
      const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
      if (seen.has(key)) continue;
      // Keep the selected pathname available to the repository's leaf/identity
      // validation; passing only realpath would conceal a replacement link.
      // Preserve the path the user actually selected when checking whether to
      // reattach an existing grant. `canonical` remains only the dedup key.
      const selectedPath = entry.path;
      let rebound = await rules.reattachRoot(selectedPath);
      if (rebound === null) {
        const selectedKey = path.resolve(selectedPath);
        const dormantGrant = temporarilyUnavailableGrants.find((grant) => {
          const grantKey = path.resolve(grant.path);
          return process.platform === "win32" ? grantKey.toLowerCase() === selectedKey.toLowerCase() : grantKey === selectedKey;
        });
        if (dormantGrant !== undefined) {
          rebound = await rules.reattachGrant(dormantGrant, selectedPath);
          if (rebound !== null) reactivatedGrantIds.push(dormantGrant.id);
        }
      }
      const scan = rebound ?? await rules.addRoot(selectedPath, entry.profile);
      if (rebound === null) addedRootIds.push(scan.root.id);
      else {
        reboundRootIds.push(scan.root.id);
        if (reactivatedGrantIds.includes(scan.root.id)) addedRootIds.push(scan.root.id);
      }
      scans.push(scan);
      seen.add(process.platform === "win32" ? scan.root.path.toLowerCase() : scan.root.path);
    }
    return { scans, rootIds: [...new Set([...addedRootIds, ...reboundRootIds])], addedRootIds, reboundRootIds, reactivatedGrantIds };
  } catch (error) {
    await rollbackRoots(rules, addedRootIds);
    throw error;
  }
}

export function createConnectorServer(options: ConnectorServerOptions): ConnectorServer {
  const requestId = options.requestId ?? randomUUID;
  const harnesses = options.harnesses ?? createHarnessesService({
    discoverHarnesses: options.discoverHarnesses ?? (async () => []),
  });
  const rules = options.rules ?? new RuleRepository();
  const sessions = options.sessions ?? new RuleSessionStore(options.bootstrapToken);
  const suggestions = resolveRootSuggestionPaths(options.homeDirectory ?? homedir(), options.claudeConfigDirectory ?? process.env.CLAUDE_CONFIG_DIR);
  const sync = options.sync ?? new RuleSyncService(rules);
  const evaluation = options.evaluation;
  const stateStore = options.stateStore;
  let temporarilyUnavailableGrants: ConnectorStateSnapshot["roots"] = [];
  const exportRootGrants = () => {
    const active = rules.exportRootGrants();
    const activeIds = new Set(active.map(({ id }) => id));
    return [...active, ...temporarilyUnavailableGrants.filter(({ id }) => !activeIds.has(id))];
  };
  if (stateStore) {
    sessions.setPersistence((persistedSessions) => stateStore.update((current) => {
      const sessionIds = new Set(persistedSessions.map(({ id: sessionId }) => sessionId));
      return { ...current, roots: exportRootGrants(), sessions: persistedSessions,
        syncRecords: current.syncRecords.filter(({ sessionId }) => sessionIds.has(sessionId)) };
    }));
    sync.setPersistence((syncRecords) => stateStore.update((current) => ({ ...current, syncRecords })));
  }
  const isRuleSessionAuthorized = options.isRuleSessionAuthorized ?? ((request) => sessions.isAuthorized(request));
  const isRuleRootAuthorized = options.isRuleRootAuthorized ?? ((request, rootId) => sessions.isAuthorizedForRoot(request, rootId));
  const server = createServer(async (request, response) => {
    const id = requestId();
    const url = new URL(request.url ?? "/", `http://${LOOPBACK_ADDRESS}`);
    const { pathname } = url;

    const hostHeader = request.headers.host;
    if (hostHeader && !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(hostHeader)) {
      writeJson(response, 403, { code: "HOST_DENIED", message: "请求 Host 必须是本机回环地址。", requestId: id });
      return;
    }

    if (pathname.startsWith("/api/")) {
      const allowedOrigins = new Set((process.env.SKILLSTUDIO_WEB_ORIGINS ?? "http://127.0.0.1:5173,http://127.0.0.1:4173,http://127.0.0.1:8080")
        .split(",").map((value) => value.trim()).filter((value) => {
          try { const parsed = new URL(value); return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && parsed.origin === value; }
          catch { return false; }
        }));
      const origin = request.headers.origin;
      if (origin !== undefined && !allowedOrigins.has(origin)) { writeJson(response, 403, { code: "ORIGIN_DENIED", message: "Web 来源未获授权。", requestId: id }); return; }
      if (origin) {
        response.setHeader("Access-Control-Allow-Origin", origin);
        response.setHeader("Access-Control-Allow-Credentials", "true");
        response.setHeader("Vary", "Origin");
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" });
        response.end();
        return;
      }
    }

    if (pathname.startsWith("/api/evaluation/")) {
      const origin = request.headers.origin;
      if (request.method !== "GET" && !origin && !request.headers.authorization) {
        writeJson(response, 403, { code: "ORIGIN_REQUIRED", message: "写入请求需要可信来源。", requestId: id }); return;
      }
      if (!evaluation) { writeJson(response, 404, notFound(id)); return; }
      const owner = sessions.getSessionId(request);
      if (!isRuleSessionAuthorized(request) || !owner) { writeJson(response, 401, unauthorized(id)); return; }
      const caseId = pathname.match(/^\/api\/evaluation\/cases\/([0-9a-f-]{36})$/)?.[1];
      const preflightCaseId = pathname.match(/^\/api\/evaluation\/cases\/([0-9a-f-]{36})\/preflight$/)?.[1];
      const groupId = pathname.match(/^\/api\/evaluation\/run-groups\/([0-9a-f-]{36})$/)?.[1];
      const cancelGroupId = pathname.match(/^\/api\/evaluation\/run-groups\/([0-9a-f-]{36})\/cancel$/)?.[1];
      const cancelExecutionIds = pathname.match(/^\/api\/evaluation\/run-groups\/([0-9a-f-]{36})\/executions\/([0-9a-f-]{36})\/cancel$/);
      const logIds = pathname.match(/^\/api\/evaluation\/run-groups\/([0-9a-f-]{36})\/executions\/([0-9a-f-]{36})\/log$/);
      const diffIds = pathname.match(/^\/api\/evaluation\/run-groups\/([0-9a-f-]{36})\/executions\/([0-9a-f-]{36})\/diff$/);
      try {
        if (pathname === "/api/evaluation/cases" && request.method === "GET") { writeJson(response, 200, createEnvelope(id, evaluation.listCases(owner))); return; }
        if (pathname === "/api/evaluation/cases" && request.method === "POST" || caseId && request.method === "PUT") {
          const input = parseCaseInput(await readJsonBody(request));
          if (!input) { writeJson(response, 400, { code: "INVALID_CASE", message: "测试案例字段无效。", requestId: id }); return; }
          const summary = rules.listRules().find((rule) => rule.id === input.skillRuleId && rule.format === "skill");
          if (!summary || !isRuleRootAuthorized(request, summary.rootId)) { writeJson(response, 403, { code: "SKILL_NOT_AUTHORIZED", message: "Skill 不在已授权目录中。", requestId: id }); return; }
          writeJson(response, caseId ? 200 : 201, createEnvelope(id, await evaluation.saveCase(owner, input, caseId)));
          return;
        }
        if (caseId && request.method === "GET") { const value = evaluation.getCase(owner, caseId); writeJson(response, value ? 200 : 404, value ? createEnvelope(id, value) : notFound(id)); return; }
        if (preflightCaseId && request.method === "POST") {
          const value = evaluation.getCase(owner, preflightCaseId);
          const summary = value && rules.listRules().find((rule) => rule.id === value.skillRuleId);
          if (!value || !summary || !isRuleRootAuthorized(request, summary.rootId)) { writeJson(response, 404, notFound(id)); return; }
          writeJson(response, 200, createEnvelope(id, await evaluation.preflight(owner, preflightCaseId)));
          return;
        }
        if (pathname === "/api/evaluation/run-groups" && request.method === "GET") { writeJson(response, 200, createEnvelope(id, evaluation.listGroups(owner))); return; }
        if (pathname === "/api/evaluation/run-groups" && request.method === "POST") {
          const body = await readJsonBody(request);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || typeof (body as { preparedId?: unknown }).preparedId !== "string") {
            writeJson(response, 400, { code: "INVALID_REQUEST", message: "缺少预检编号。", requestId: id }); return;
          }
          writeJson(response, 201, createEnvelope(id, await evaluation.start(owner, (body as { preparedId: string }).preparedId)));
          return;
        }
        if (groupId && request.method === "GET") { const value = evaluation.getGroup(owner, groupId); writeJson(response, value ? 200 : 404, value ? createEnvelope(id, value) : notFound(id)); return; }
        if (groupId && request.method === "DELETE") { const deleted = await evaluation.deleteRunGroup(owner, groupId); writeJson(response, deleted ? 200 : 404, deleted ? createEnvelope(id, { deleted: true }) : notFound(id)); return; }
        if (cancelGroupId && request.method === "POST") { const canceled = await evaluation.cancel(owner, cancelGroupId); writeJson(response, canceled ? 200 : 404, canceled ? createEnvelope(id, { canceled: true }) : notFound(id)); return; }
        if (cancelExecutionIds && request.method === "POST") { const canceled = await evaluation.cancelExecution(owner, cancelExecutionIds[1]!, cancelExecutionIds[2]!); writeJson(response, canceled ? 200 : 404, canceled ? createEnvelope(id, { canceled: true }) : notFound(id)); return; }
        if (pathname === "/api/evaluation/reviews" && request.method === "POST") {
          const review = parseHumanReview(await readJsonBody(request));
          if (!review) { writeJson(response, 400, { code: "INVALID_REVIEW", message: "人工评价无效。", requestId: id }); return; }
          const { groupId: reviewedGroupId, ...fields } = review;
          writeJson(response, 200, createEnvelope(id, await evaluation.review(owner, reviewedGroupId, fields)));
          return;
        }
        if (logIds && request.method === "GET") {
          const kind = url.searchParams.get("kind");
          if (kind !== "stdout" && kind !== "stderr") { writeJson(response, 400, { code: "INVALID_REQUEST", message: "日志类型无效。", requestId: id }); return; }
          writeJson(response, 200, createEnvelope(id, await evaluation.readLog(owner, logIds[1]!, logIds[2]!, kind)));
          return;
        }
        if (diffIds && request.method === "GET") {
          writeJson(response, 200, createEnvelope(id, await evaluation.readDiff(owner, diffIds[1]!, diffIds[2]!)));
          return;
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "EVALUATION_FAILED";
        const conflict = ["CASE_CHANGED", "PREFLIGHT_CHANGED", "PREFLIGHT_BLOCKED", "RUN_GROUP_ACTIVE"].includes(reason);
        writeJson(response, conflict ? 409 : reason.endsWith("_NOT_FOUND") ? 404 : 400,
          { code: conflict ? reason : reason.endsWith("_NOT_FOUND") ? "NOT_FOUND" : "EVALUATION_FAILED", message: reason, requestId: id });
        return;
      }
      writeJson(response, 404, notFound(id));
      return;
    }

    if (pathname === "/api/root-suggestions" && request.method === "POST") {
      if (!sessions.canBootstrap(request)) { writeJson(response, 401, unauthorized(id)); return; }
      writeJson(response, 200, createEnvelope(id, await inspectRootSuggestions(suggestions)));
      return;
    }

    if (pathname === "/api/bootstrap" && request.method === "POST") {
      const reservation = sessions.reserveBootstrap(request);
      if (reservation === null) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      let registration: Awaited<ReturnType<typeof addBootstrapRoots>> | undefined;
      let persistenceAttempted = false;
      let sessionToken: string | null = null;
      try {
        const body = await readJsonBody(request);
        if (!isBootstrapRequest(body)) {
          writeJson(response, 400, invalidRuleQuery(id));
          sessions.abortBootstrap(reservation);
          return;
        }
        registration = await addBootstrapRoots(rules, body.roots, body.suggestionIds ?? [], suggestions,
          options.afterCandidateInspectionForTests, temporarilyUnavailableGrants);
        persistenceAttempted = true;
        sessionToken = await sessions.commitBootstrap(reservation, registration.rootIds, registration.reboundRootIds);
        if (sessionToken === null) {
          await rollbackRoots(rules, registration.addedRootIds);
          sessions.abortBootstrap(reservation);
          writeJson(response, 401, unauthorized(id));
          return;
        }
      } catch (error) {
        sessions.abortBootstrap(reservation);
        if (registration !== undefined) {
          await rollbackRoots(rules, registration.addedRootIds);
          if (stateStore) {
            const currentSessions = sessions.exportPersistedSessions();
            const activeSessionIds = new Set(currentSessions.map(({ id: sessionId }) => sessionId));
            const currentHistory = sync.exportPersistedHistory().filter(({ sessionId }) => activeSessionIds.has(sessionId));
            // Also repair the on-disk image when rename committed before a later fsync error.
            const reconciled = { roots: exportRootGrants(), sessions: currentSessions, syncRecords: currentHistory };
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try { await stateStore.save(reconciled); break; }
              catch { /* A second atomic replace repairs a transient post-rename fsync failure. */ }
            }
          }
        }
        if (persistenceAttempted) {
          writeJson(response, 503, { code: "STATE_UNAVAILABLE", message: "授权状态暂时无法持久保存，请重试。", requestId: id });
          return;
        }
        const reactivatedIds = new Set(registration?.reactivatedGrantIds ?? []);
        temporarilyUnavailableGrants = temporarilyUnavailableGrants.filter(({ id: rootId }) => !reactivatedIds.has(rootId));
        writeJson(response, 400, error instanceof RuleRepositoryError && error.code === "INVALID_REQUEST"
          && error.message === "该目录与已登记的根目录重复或重叠。"
          ? { code: "INVALID_REQUEST", message: "授权目录重复或相互包含，请选择父目录或子目录中的一个", requestId: id }
          : invalidRuleQuery(id));
        return;
      }
      writeJson(response, 201, createEnvelope(id, { roots: registration!.scans.map((scan) => ({ ...scan.root, availability: "available" as const })) }), {
        "Set-Cookie": `${SESSION_COOKIE_NAME}=${sessionToken!}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`,
      });
      return;
    }

    if (pathname === "/api/roots" && request.method === "POST") {
      if (!isRuleSessionAuthorized(request) || sessions.getSessionId(request) === null) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      if ([...url.searchParams].length > 0) { writeJson(response, 400, invalidRuleQuery(id)); return; }
      let body: unknown;
      try { body = await readJsonBody(request); } catch (error) {
        writeJson(response, error instanceof Error && error.message === "body too large" ? 413 : 400,
          error instanceof Error && error.message === "body too large"
            ? { code: "LIMIT_EXCEEDED", message: "目录请求超过大小限制。", requestId: id }
            : invalidRuleQuery(id));
        return;
      }
      const rootPath = parseAddRootRequest(body);
      if (rootPath === null || !path.isAbsolute(rootPath)) { writeJson(response, 400, invalidRuleQuery(id)); return; }
      const previousUnavailableGrants = [...temporarilyUnavailableGrants];
      let registration: Awaited<ReturnType<typeof addBootstrapRoots>> | undefined;
      let persistenceAttempted = false;
      try {
        registration = await addBootstrapRoots(rules, [rootPath], [], suggestions,
          options.afterCandidateInspectionForTests, temporarilyUnavailableGrants);
        const scan = registration.scans[0];
        if (scan === undefined || registration.rootIds.length !== 1) throw new RuleRepositoryError("INVALID_REQUEST", "目录授权请求无效。");
        persistenceAttempted = true;
        if (!await sessions.grantRoot(request, scan.root.id)) {
          throw new RuleRepositoryError("INVALID_REQUEST", "该目录已在当前会话中授权。");
        }
        writeJson(response, 201, createEnvelope(id, {
          ...scan,
          root: { ...scan.root, availability: "available" },
        }));
      } catch (error) {
        if (registration !== undefined) {
          await rollbackRoots(rules, registration.addedRootIds);
          temporarilyUnavailableGrants = previousUnavailableGrants;
        }
        if (persistenceAttempted && !(error instanceof RuleRepositoryError)) {
          writeJson(response, 503, { code: "STATE_UNAVAILABLE", message: "授权状态暂时无法持久保存，请重试。", requestId: id });
          return;
        }
        writeRuleError(response, id, error);
      }
      return;
    }

    const revokeRootId = pathname.match(/^\/api\/roots\/([^/]+)$/)?.[1];
    if (revokeRootId !== undefined && request.method === "DELETE") {
      if (!isRuleSessionAuthorized(request) || sessions.getSessionId(request) === null) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      if ([...url.searchParams].length > 0) { writeJson(response, 400, invalidRuleQuery(id)); return; }
      let decodedRootId: string;
      try { decodedRootId = decodeURIComponent(revokeRootId); } catch {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      if (!sessions.isRootGranted(request, decodedRootId)) { writeJson(response, 404, notFound(id)); return; }

      const previousUnavailableGrants = [...temporarilyUnavailableGrants];
      const activeGrant = rules.exportRootGrants().find(({ id: rootId }) => rootId === decodedRootId);
      const unavailableGrant = temporarilyUnavailableGrants.find(({ id: rootId }) => rootId === decodedRootId);
      const removeSharedRoot = !sessions.hasOtherSessionGrant(request, decodedRootId);
      let repositoryRootRemoved = false;
      if (removeSharedRoot && activeGrant !== undefined) {
        try { await rules.removeRoot(decodedRootId); repositoryRootRemoved = true; }
        catch (error) { writeRuleError(response, id, error); return; }
      }
      if (removeSharedRoot && unavailableGrant !== undefined) {
        temporarilyUnavailableGrants = temporarilyUnavailableGrants.filter(({ id: rootId }) => rootId !== decodedRootId);
      }
      try {
        if (!await sessions.revokeRoot(request, decodedRootId)) { writeJson(response, 404, notFound(id)); return; }
        writeJson(response, 200, createEnvelope(id, { rootId: decodedRootId }));
      } catch {
        temporarilyUnavailableGrants = previousUnavailableGrants;
        if (repositoryRootRemoved && activeGrant !== undefined) {
          const restored = await rules.restoreRootsDetailed([activeGrant]);
          temporarilyUnavailableGrants = [...temporarilyUnavailableGrants, ...restored.temporarilyUnavailable];
        }
        if (stateStore) {
          const currentSessions = sessions.exportPersistedSessions();
          const activeSessionIds = new Set(currentSessions.map(({ id: sessionId }) => sessionId));
          const reconciled = { roots: exportRootGrants(), sessions: currentSessions,
            syncRecords: sync.exportPersistedHistory().filter(({ sessionId }) => activeSessionIds.has(sessionId)) };
          try { await stateStore.save(reconciled); } catch { /* Keep the in-memory authorization state and report the persistence failure. */ }
        }
        writeJson(response, 503, { code: "STATE_UNAVAILABLE", message: "授权状态暂时无法持久保存，目录授权未更改。", requestId: id });
      }
      return;
    }

    if (pathname === "/api/rules" && request.method === "POST") {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      let body: unknown;
      try { body = await readJsonBody(request, 7 * 1024 * 1024); } catch (error) {
        if (error instanceof Error && error.message === "body too large") {
          writeJson(response, 413, { code: "LIMIT_EXCEEDED", message: "规则请求超过大小限制。", requestId: id });
        } else writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      const createRequest = parseCreateRuleRequest(body);
      if (createRequest === null) {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      if (!isRuleRootAuthorized(request, createRequest.rootId)) {
        writeJson(response, 403, { code: "PATH_OUTSIDE_ROOT", message: "该会话未授权此规则根目录。", requestId: id });
        return;
      }
      try {
        writeJson(response, 201, createEnvelope(id, await rules.createRule(createRequest)));
      } catch (error) { writeRuleError(response, id, error); }
      return;
    }

    if (pathname === "/api/sync/previews" && request.method === "POST") {
      if (!isRuleSessionAuthorized(request)) { writeJson(response, 401, unauthorized(id)); return; }
      const sessionId = sessions.getSessionId(request);
      if (sessionId === null) { writeJson(response, 401, unauthorized(id)); return; }
      let body: unknown;
      try { body = await readJsonBody(request); } catch (error) {
        writeSyncError(response, id, new RuleSyncServiceError(
          error instanceof Error && error.message === "body too large" ? "LIMIT_EXCEEDED" : "INVALID_REQUEST", "",
        ));
        return;
      }
      const previewRequest = parseSyncPreviewRequest(body);
      if (previewRequest === null) { writeSyncError(response, id, new RuleSyncServiceError("INVALID_REQUEST", "")); return; }
      const source = rules.listRules().find((rule) => rule.id === previewRequest.sourceRuleId);
      if (source === undefined) { writeSyncError(response, id, new RuleSyncServiceError("NOT_FOUND", "")); return; }
      if (!isRuleRootAuthorized(request, source.rootId) || !isRuleRootAuthorized(request, previewRequest.targetRootId)) {
        writeSyncError(response, id, new RuleSyncServiceError("PATH_OUTSIDE_ROOT", ""));
        return;
      }
      try { writeJson(response, 201, createEnvelope(id, await sync.createPreview(sessionId, previewRequest))); }
      catch (error) { writeSyncError(response, id, error); }
      return;
    }

    const confirmPreviewId = pathname.match(/^\/api\/sync\/previews\/([^/]+)\/confirm$/)?.[1];
    if (confirmPreviewId !== undefined && request.method === "POST") {
      if (!isRuleSessionAuthorized(request)) { writeJson(response, 401, unauthorized(id)); return; }
      const sessionId = sessions.getSessionId(request);
      if (sessionId === null) { writeJson(response, 401, unauthorized(id)); return; }
      let decodedId: string;
      try { decodedId = decodeURIComponent(confirmPreviewId); } catch {
        writeSyncError(response, id, new RuleSyncServiceError("INVALID_REQUEST", "")); return;
      }
      let body: unknown;
      try { body = await readJsonBody(request); } catch (error) {
        writeSyncError(response, id, new RuleSyncServiceError(
          error instanceof Error && error.message === "body too large" ? "LIMIT_EXCEEDED" : "INVALID_REQUEST", "",
        ));
        return;
      }
      const bodyId = parseSyncConfirmation(body);
      if (bodyId === null || bodyId !== decodedId) {
        writeSyncError(response, id, new RuleSyncServiceError("INVALID_REQUEST", "")); return;
      }
      try { writeJson(response, 200, createEnvelope(id, await sync.confirm(sessionId, decodedId,
        (rootId) => isRuleRootAuthorized(request, rootId)))); }
      catch (error) { writeSyncError(response, id, error); }
      return;
    }

    const updateRuleId = pathname.match(/^\/api\/rules\/([^/]+)\/content$/)?.[1];
    if (updateRuleId !== undefined && request.method === "PUT") {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      let decodedRuleId: string;
      try { decodedRuleId = decodeURIComponent(updateRuleId); } catch {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      const summary = rules.listRules().find((rule) => rule.id === decodedRuleId);
      if (summary === undefined) {
        writeJson(response, 404, notFound(id));
        return;
      }
      if (!isRuleRootAuthorized(request, summary.rootId)) {
        writeJson(response, 403, { code: "PATH_OUTSIDE_ROOT", message: "该会话未授权此规则根目录。", requestId: id });
        return;
      }
      let body: unknown;
      try { body = await readJsonBody(request, 7 * 1024 * 1024); } catch (error) {
        if (error instanceof Error && error.message === "body too large") {
          writeJson(response, 413, { code: "LIMIT_EXCEEDED", message: "规则请求超过大小限制。", requestId: id });
        } else writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      const updateRequest = parseUpdateRuleRequest(body);
      if (updateRequest === null) {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      try {
        writeJson(response, 200, createEnvelope(id, await rules.updateRule(decodedRuleId, updateRequest)));
      } catch (error) { writeRuleError(response, id, error); }
      return;
    }

    const scanRootId = pathname.match(/^\/api\/roots\/([^/]+)\/scan$/)?.[1];
    if (scanRootId !== undefined && request.method === "POST") {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      let decodedRootId: string;
      try { decodedRootId = decodeURIComponent(scanRootId); } catch {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      if (!isRuleRootAuthorized(request, decodedRootId)) {
        writeJson(response, 403, { code: "PATH_OUTSIDE_ROOT", message: "该会话未授权此规则根目录。", requestId: id });
        return;
      }
      if ([...url.searchParams].length > 0) {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      try {
        writeJson(response, 200, createEnvelope(id, await rules.scan(decodedRootId)));
      } catch (error) {
        writeScanError(response, id, error);
      }
      return;
    }

    if (request.method !== "GET") {
      writeJson(response, 404, notFound(id));
      return;
    }

    if (pathname === "/api/health") {
      writeJson(response, 200, createEnvelope(id, { status: "ok" }));
      return;
    }

    if (pathname === "/api/harnesses") {
      try {
        writeJson(response, 200, createEnvelope(id, await harnesses.list()));
      } catch {
        writeJson(response, 500, {
          code: "INTERNAL",
          message: "The connector could not load harness status.",
          requestId: id,
        });
      }
      return;
    }

    if (pathname === "/api/adapters") {
      writeJson(response, 200, createEnvelope(id, listToolAdapters()));
      return;
    }

    if (pathname === "/api/session") {
      if (!isRuleSessionAuthorized(request)) { writeJson(response, 401, unauthorized(id)); return; }
      if ([...url.searchParams].length > 0) { writeJson(response, 400, invalidRuleQuery(id)); return; }
      const activeRoots = new Map(rules.listRoots().map((root) => [root.id, root]));
      const roots = exportRootGrants()
        .filter(({ id: rootId }) => sessions.isRootGranted(request, rootId))
        .map(({ id: rootId, path: rootPath }) => ({
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          id: rootId,
          path: rootPath,
          availability: isRuleRootAuthorized(request, rootId) && activeRoots.has(rootId) ? "available" as const : "unavailable" as const,
        }));
      writeJson(response, 200, createEnvelope(id, { roots }));
      return;
    }

    if (pathname === "/api/rules") {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      const query = parseRuleQuery(url.searchParams);
      if (query === null) {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      const authorizedRootIds = rules.listRoots()
        .filter(({ id: rootId }) => isRuleRootAuthorized(request, rootId))
        .map(({ id: rootId }) => rootId);
      const visibleRules = authorizedRootIds.flatMap((rootId) => rules.listRules({ ...query, rootId }));
      writeJson(response, 200, createEnvelope(id, visibleRules));
      return;
    }

    if (pathname === "/api/sync/records") {
      if (!isRuleSessionAuthorized(request)) { writeJson(response, 401, unauthorized(id)); return; }
      const sessionId = sessions.getSessionId(request);
      if (sessionId === null) { writeJson(response, 401, unauthorized(id)); return; }
      if ([...url.searchParams].length > 0) { writeSyncError(response, id, new RuleSyncServiceError("INVALID_REQUEST", "")); return; }
      const activeRootIds = new Set(rules.listRoots().filter(({ id: rootId }) => isRuleRootAuthorized(request, rootId)).map(({ id: rootId }) => rootId));
      writeJson(response, 200, createEnvelope(id, sync.listRecords(sessionId, activeRootIds).map((record) =>
        record.errorCode === undefined ? record : {
          ...record, reason: SYNC_ERROR_MESSAGES[record.errorCode] ?? SYNC_ERROR_MESSAGES.FAILED,
        })));
      return;
    }

    const ruleId = pathname.match(/^\/api\/rules\/([^/]+)$/)?.[1];
    if (ruleId !== undefined) {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      try {
        let decodedRuleId: string;
        try {
          decodedRuleId = decodeURIComponent(ruleId);
        } catch {
          writeJson(response, 400, invalidRuleQuery(id));
          return;
        }
        const summary = rules.listRules().find((rule) => rule.id === decodedRuleId);
        if (summary === undefined || !isRuleRootAuthorized(request, summary.rootId)) {
          writeJson(response, 404, notFound(id));
          return;
        }
        writeJson(response, 200, createEnvelope(id, await rules.getRule(decodedRuleId)));
      } catch (error) {
        if (error instanceof RuleRepositoryError && error.code === "NOT_FOUND") {
          writeJson(response, 404, notFound(id));
          return;
        }
        writeJson(response, 500, {
          code: "INTERNAL",
          message: "The connector could not load the rule.",
          requestId: id,
        });
      }
      return;
    }

    writeJson(response, 404, notFound(id));
  });

  return {
    listen: () => listen(server, options.port, options.host ?? LOOPBACK_ADDRESS),
    close: () => close(server),
    async restore() {
      await evaluation?.load();
      if (!stateStore) { sessions.activateBootstrapWindow(); return; }
      const snapshot = await stateStore.load();
      const referencedRootIds = new Set(snapshot.sessions.flatMap(({ rootIds }) => rootIds));
      const orphanRootIds = new Set(snapshot.roots.filter(({ id: rootId }) => !referencedRootIds.has(rootId)).map(({ id: rootId }) => rootId));
      const rootGrants = snapshot.roots.filter(({ id: rootId }) => !orphanRootIds.has(rootId));
      const rootReport = await rules.restoreRootsDetailed(rootGrants);
      const revokedRootIds = new Set([...orphanRootIds, ...rootReport.revokedRootIds]);
      temporarilyUnavailableGrants = rootReport.temporarilyUnavailable;
      const retainedRootIds = new Set(rootGrants.filter(({ id: rootId }) => !revokedRootIds.has(rootId)).map(({ id: rootId }) => rootId));
      sessions.restore(snapshot.sessions, rootReport.verifiedRootIds, retainedRootIds);
      const validSessions = sessions.exportPersistedSessions();
      const validSessionIds = new Set(validSessions.map(({ id: sessionId }) => sessionId));
      const safeHistory = snapshot.syncRecords.map(({ sessionId, records }) => ({ sessionId, records: records.filter((record) =>
        !revokedRootIds.has(record.source.rootId) && !revokedRootIds.has(record.target.rootId)) }));
      sync.restoreHistory(safeHistory, validSessionIds);
      await stateStore.save({ roots: exportRootGrants(), sessions: validSessions, syncRecords: sync.exportPersistedHistory() });
      sessions.activateBootstrapWindow();
    },
    address: () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Connector server is not listening.");
      }
      return address;
    },
  };
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      server.off("listening", ready);
      reject(error);
    };
    const ready = (): void => {
      server.off("error", fail);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Connector server did not expose a TCP address."));
        return;
      }
      resolve(address.port);
    };

    server.once("error", fail);
    server.once("listening", ready);
    server.listen({ host, port });
  });
}

function close(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}
