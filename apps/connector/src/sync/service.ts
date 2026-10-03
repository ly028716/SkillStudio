import { randomUUID } from "node:crypto";
import path from "node:path";
import { CONTRACT_SCHEMA_VERSION, type CreateSyncPreviewRequest, type SyncPreview, type SyncRecord, type SyncSource } from "@skillstudio/contracts";
import { convertRule } from "../rules/converters.js";
import { RuleRepository, RuleRepositoryError } from "../rules/repository.js";
import { SYNC_HISTORY_PERSISTENCE_WARNING, type ConnectorStateStore, type PersistedSyncHistory } from "../state/store.js";

const TTL = 300_000;
const MAX_BYTES = 1024 * 1024;
type ErrorCode = "INVALID_REQUEST" | "NOT_FOUND" | "UNAUTHORIZED" | "CONFLICT" | "PREVIEW_EXPIRED" | "LIMIT_EXCEEDED" | "ALREADY_EXISTS" | "PATH_OUTSIDE_ROOT" | "ROOT_UNAVAILABLE" | "UNSUPPORTED_FILESYSTEM" | "FAILED";

export class RuleSyncServiceError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly currentVersion?: string | null) { super(message); this.name = "RuleSyncServiceError"; }
}

interface StoredPreview { sessionId: string; expiresAt: number; preview: SyncPreview; evictionTimer?: NodeJS.Timeout }
interface ExpiredPreview { sessionId: string; cleanupTimer: NodeJS.Timeout }
export interface RuleSyncServiceOptions { now?: () => number; previewId?: () => string; stateStore?: ConnectorStateStore }

function samePath(a: string, b: string): boolean {
  const left = path.normalize(path.resolve(a));
  const right = path.normalize(path.resolve(b));
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function asSyncError(error: unknown): RuleSyncServiceError {
  if (error instanceof RuleSyncServiceError) return error;
  if (error instanceof RuleRepositoryError) return new RuleSyncServiceError(error.code, error.message, error.current?.contentVersion);
  return new RuleSyncServiceError("FAILED", "同步失败，请重新预览后重试。");
}

/** Process-local state; RuleRepository is the only filesystem write boundary. */
export class RuleSyncService {
  private readonly previews = new Map<string, StoredPreview>();
  private readonly expiredPreviews = new Map<string, ExpiredPreview>();
  private readonly records = new Map<string, SyncRecord[]>();
  private readonly now: () => number;
  private readonly previewId: () => string;
  private persistHistory?: (histories: PersistedSyncHistory[]) => Promise<void>;

  constructor(private readonly repository: RuleRepository, options: RuleSyncServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.previewId = options.previewId ?? randomUUID;
    if (options.stateStore) this.persistHistory = async (histories) => options.stateStore!.update((current) => ({ ...current, syncRecords: histories }));
  }

  setPersistence(callback: (histories: PersistedSyncHistory[]) => Promise<void>): void { this.persistHistory = callback; }

  restoreHistory(histories: PersistedSyncHistory[], validSessionIds: Set<string>): void {
    this.records.clear();
    for (const history of histories) if (validSessionIds.has(history.sessionId)) {
      this.records.set(history.sessionId, history.records.map((record) => ({ ...record, source: { ...record.source }, target: { ...record.target } })));
    }
    // Preview maps are deliberately never restored.
    this.previews.clear();
    this.expiredPreviews.clear();
  }

  exportPersistedHistory(): PersistedSyncHistory[] {
    return [...this.records.entries()].map(([sessionId, records]) => ({ sessionId, records: records.map((record) => ({
      ...record, source: { ...record.source, title: "" }, target: { ...record.target },
    })) }));
  }

  async createPreview(sessionId: string, request: CreateSyncPreviewRequest): Promise<SyncPreview> {
    this.evictExpired();
    if (!sessionId || !request || typeof request.sourceRuleId !== "string" ||
      typeof request.sourceVersion !== "string" || !request.sourceVersion ||
      typeof request.targetRootId !== "string") {
      throw new RuleSyncServiceError("INVALID_REQUEST", "预览请求无效。");
    }
    try {
      const source = await this.repository.getRule(request.sourceRuleId);
      if (source.contentVersion !== request.sourceVersion) throw new RuleSyncServiceError("CONFLICT", "源规则已变化，请重新预览。", source.contentVersion);
      const conversion = convertRule(source.format, source.content, request.targetFormat, request.skillMetadata);
      if (Buffer.byteLength(conversion.content, "utf8") > MAX_BYTES) throw new RuleSyncServiceError("LIMIT_EXCEEDED", "转换结果超过 1 MiB 规则上限。");
      const target = await this.repository.inspectSyncTarget(request.targetRootId, request.targetDirectory, request.targetFormat);
      const sourceRoot = this.repository.listRoots().find((root) => root.id === source.rootId);
      if (!sourceRoot) throw new RuleSyncServiceError("NOT_FOUND", "源规则根目录不存在。");
      if (samePath(path.join(sourceRoot.path, ...source.relativePath.split("/")), target.absolutePath)) {
        throw new RuleSyncServiceError("INVALID_REQUEST", "源规则与目标规则不能是同一路径。");
      }
      const now = this.now();
      const id = this.previewId();
      if (!id || this.previews.has(id)) throw new RuleSyncServiceError("FAILED", "无法创建唯一预览标识。");
      this.discardExpiredMarker(id);
      const syncSource: SyncSource = { id: source.id, rootId: source.rootId, path: source.relativePath,
        format: source.format, version: source.contentVersion, title: source.title };
      const preview: SyncPreview = {
        schemaVersion: CONTRACT_SCHEMA_VERSION, previewId: id, expiresAt: new Date(now + TTL).toISOString(),
        source: syncSource,
        target: { rootId: request.targetRootId, directory: request.targetDirectory, relativePath: target.relativePath,
          absolutePath: target.absolutePath, format: request.targetFormat,
          state: target.contentVersion === null ? "missing" : target.content === conversion.content ? "unchanged" : "existing",
          contentVersion: target.contentVersion, currentContent: target.content },
        content: conversion.content, warnings: conversion.warnings, canConfirm: conversion.canConfirm,
      };
      if (preview.canConfirm) {
        const stored: StoredPreview = { sessionId, expiresAt: now + TTL,
        preview: { ...preview, source: { ...preview.source }, target: { ...preview.target },
          warnings: preview.warnings.map((warning) => ({ ...warning })) } };
        this.previews.set(id, stored);
        stored.evictionTimer = setTimeout(() => this.expirePreview(id, stored), TTL);
        stored.evictionTimer.unref();
      }
      return preview;
    } catch (error) { throw asSyncError(error); }
  }

  async confirm(sessionId: string, previewId: string, isRootAuthorized: (rootId: string) => boolean): Promise<SyncRecord> {
    const stored = this.previews.get(previewId);
    if (!stored || stored.sessionId !== sessionId) {
      const expired = this.expiredPreviews.get(previewId);
      if (expired?.sessionId === sessionId) {
        this.discardExpiredMarker(previewId);
        throw new RuleSyncServiceError("PREVIEW_EXPIRED", "预览已过期，请重新预览。");
      }
      throw new RuleSyncServiceError("NOT_FOUND", "预览不存在或已被使用，请重新预览。");
    }
    // Consume before any await to prevent two simultaneous confirmations.
    this.discardPreview(previewId, stored);
    const preview = stored.preview;
    try {
      if (this.now() >= stored.expiresAt) throw new RuleSyncServiceError("PREVIEW_EXPIRED", "预览已过期，请重新预览。");
      if (!isRootAuthorized(preview.source.rootId) || !isRootAuthorized(preview.target.rootId)) {
        throw new RuleSyncServiceError("UNAUTHORIZED", "源规则或目标目录不再属于当前配对会话。");
      }
      const source = await this.repository.getRule(preview.source.id);
      if (source.rootId !== preview.source.rootId || source.contentVersion !== preview.source.version) {
        throw new RuleSyncServiceError("CONFLICT", "源规则已变化，请重新预览。", source.contentVersion);
      }
      const target = await this.repository.inspectSyncTarget(preview.target.rootId, preview.target.directory, preview.target.format);
      if (target.contentVersion !== preview.target.contentVersion || target.relativePath !== preview.target.relativePath ||
        !samePath(target.absolutePath, preview.target.absolutePath)) {
        throw new RuleSyncServiceError("CONFLICT", "目标规则已变化，请重新预览。", target.contentVersion);
      }
      const sourceRoot = this.repository.listRoots().find((root) => root.id === source.rootId);
      if (!sourceRoot || samePath(path.join(sourceRoot.path, ...source.relativePath.split("/")), target.absolutePath)) {
        throw new RuleSyncServiceError("CONFLICT", "源规则或目标路径已变化，请重新预览。");
      }
      let status: SyncRecord["status"];
      if (target.content === preview.content) status = "unchanged";
      else {
        await this.repository.writeSyncTarget({ rootId: preview.target.rootId, relativeDirectory: preview.target.directory,
          format: preview.target.format, content: preview.content, expectedVersion: preview.target.contentVersion });
        status = preview.target.contentVersion === null ? "created" : "updated";
      }
      return await this.addRecord(sessionId, preview, status);
    } catch (error) {
      const failure = asSyncError(error);
      await this.addRecord(sessionId, preview, failure.code === "CONFLICT" ? "conflict" : "failed", failure);
      throw failure;
    }
  }

  listRecords(sessionId: string, activeRootIds: Set<string> = new Set(this.repository.listRoots().map(({ id }) => id))): SyncRecord[] {
    this.evictExpired();
    return (this.records.get(sessionId) ?? []).filter((record) => activeRootIds.has(record.source.rootId)
      && activeRootIds.has(record.target.rootId))
      .map((record) => ({ ...record, source: { ...record.source }, target: { ...record.target } }));
  }

  private discardPreview(id: string, stored: StoredPreview): void {
    if (this.previews.get(id) !== stored) return;
    this.previews.delete(id);
    if (stored.evictionTimer) clearTimeout(stored.evictionTimer);
  }

  private expirePreview(id: string, stored: StoredPreview): void {
    if (this.previews.get(id) !== stored) return;
    this.discardPreview(id, stored);
    const cleanupTimer = setTimeout(() => this.discardExpiredMarker(id), TTL);
    cleanupTimer.unref();
    this.expiredPreviews.set(id, { sessionId: stored.sessionId, cleanupTimer });
  }

  private discardExpiredMarker(id: string): void {
    const marker = this.expiredPreviews.get(id);
    if (!marker) return;
    this.expiredPreviews.delete(id);
    clearTimeout(marker.cleanupTimer);
  }

  private evictExpired(): void {
    const now = this.now();
    for (const [id, stored] of this.previews) {
      if (now >= stored.expiresAt) this.expirePreview(id, stored);
    }
  }

  private async addRecord(sessionId: string, preview: SyncPreview, status: SyncRecord["status"], error?: RuleSyncServiceError): Promise<SyncRecord> {
    const record: SyncRecord = { id: preview.previewId, time: new Date(this.now()).toISOString(), source: { ...preview.source },
      target: { rootId: preview.target.rootId, relativePath: preview.target.relativePath, format: preview.target.format },
      status, ...(error ? { errorCode: error.code, reason: error.message } : {}) };
    const records = this.records.get(sessionId) ?? [];
    records.unshift(record);
    if (records.length > 100) records.length = 100;
    this.records.set(sessionId, records);
    try { await this.persistHistory?.(this.exportPersistedHistory()); }
    catch {
      record.reason = error === undefined ? SYNC_HISTORY_PERSISTENCE_WARNING : `${record.reason ?? "同步操作未完成。"} ${SYNC_HISTORY_PERSISTENCE_WARNING}`;
    }
    return { ...record, source: { ...record.source }, target: { ...record.target } };
  }
}
