import { randomUUID } from "node:crypto";
import path from "node:path";
import { CONTRACT_SCHEMA_VERSION, type CreateSyncPreviewRequest, type SyncPreview, type SyncRecord, type SyncSource } from "@skillstudio/contracts";
import { convertRule } from "../rules/converters.js";
import { RuleRepository, RuleRepositoryError } from "../rules/repository.js";

const TTL = 300_000;
const MAX_BYTES = 1024 * 1024;
type ErrorCode = "INVALID_REQUEST" | "NOT_FOUND" | "UNAUTHORIZED" | "CONFLICT" | "PREVIEW_EXPIRED" | "LIMIT_EXCEEDED" | "ALREADY_EXISTS" | "PATH_OUTSIDE_ROOT" | "ROOT_UNAVAILABLE" | "UNSUPPORTED_FILESYSTEM" | "FAILED";

export class RuleSyncServiceError extends Error {
  constructor(readonly code: ErrorCode, message: string) { super(message); this.name = "RuleSyncServiceError"; }
}

interface StoredPreview { sessionId: string; expiresAt: number; preview: SyncPreview }
export interface RuleSyncServiceOptions { now?: () => number; previewId?: () => string }

function samePath(a: string, b: string): boolean {
  const left = path.normalize(path.resolve(a));
  const right = path.normalize(path.resolve(b));
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function asSyncError(error: unknown): RuleSyncServiceError {
  if (error instanceof RuleSyncServiceError) return error;
  if (error instanceof RuleRepositoryError) return new RuleSyncServiceError(error.code, error.message);
  return new RuleSyncServiceError("FAILED", "同步失败，请重新预览后重试。");
}

/** Process-local state; RuleRepository is the only filesystem write boundary. */
export class RuleSyncService {
  private readonly previews = new Map<string, StoredPreview>();
  private readonly records = new Map<string, SyncRecord[]>();
  private readonly now: () => number;
  private readonly previewId: () => string;

  constructor(private readonly repository: RuleRepository, options: RuleSyncServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.previewId = options.previewId ?? randomUUID;
  }

  async createPreview(sessionId: string, request: CreateSyncPreviewRequest): Promise<SyncPreview> {
    if (!sessionId || !request || typeof request.sourceRuleId !== "string" ||
      typeof request.sourceVersion !== "string" || !request.sourceVersion ||
      typeof request.targetRootId !== "string") {
      throw new RuleSyncServiceError("INVALID_REQUEST", "预览请求无效。");
    }
    try {
      const source = await this.repository.getRule(request.sourceRuleId);
      if (source.contentVersion !== request.sourceVersion) throw new RuleSyncServiceError("CONFLICT", "源规则已变化，请重新预览。");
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
      if (preview.canConfirm) this.previews.set(id, { sessionId, expiresAt: now + TTL,
        preview: { ...preview, source: { ...preview.source }, target: { ...preview.target },
          warnings: preview.warnings.map((warning) => ({ ...warning })) } });
      return preview;
    } catch (error) { throw asSyncError(error); }
  }

  async confirm(sessionId: string, previewId: string, isRootAuthorized: (rootId: string) => boolean): Promise<SyncRecord> {
    const stored = this.previews.get(previewId);
    if (!stored || stored.sessionId !== sessionId) throw new RuleSyncServiceError("NOT_FOUND", "预览不存在或已被使用，请重新预览。");
    // Consume before any await to prevent two simultaneous confirmations.
    this.previews.delete(previewId);
    const preview = stored.preview;
    try {
      if (this.now() >= stored.expiresAt) throw new RuleSyncServiceError("PREVIEW_EXPIRED", "预览已过期，请重新预览。");
      if (!isRootAuthorized(preview.source.rootId) || !isRootAuthorized(preview.target.rootId)) {
        throw new RuleSyncServiceError("UNAUTHORIZED", "源规则或目标目录不再属于当前配对会话。");
      }
      const source = await this.repository.getRule(preview.source.id);
      if (source.rootId !== preview.source.rootId || source.contentVersion !== preview.source.version) {
        throw new RuleSyncServiceError("CONFLICT", "源规则已变化，请重新预览。");
      }
      const target = await this.repository.inspectSyncTarget(preview.target.rootId, preview.target.directory, preview.target.format);
      if (target.contentVersion !== preview.target.contentVersion || target.relativePath !== preview.target.relativePath ||
        !samePath(target.absolutePath, preview.target.absolutePath)) {
        throw new RuleSyncServiceError("CONFLICT", "目标规则已变化，请重新预览。");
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
      return this.addRecord(sessionId, preview, status);
    } catch (error) {
      const failure = asSyncError(error);
      this.addRecord(sessionId, preview, failure.code === "CONFLICT" ? "conflict" : "failed", failure);
      throw failure;
    }
  }

  listRecords(sessionId: string): SyncRecord[] {
    return (this.records.get(sessionId) ?? []).map((record) => ({ ...record, source: { ...record.source }, target: { ...record.target } }));
  }

  private addRecord(sessionId: string, preview: SyncPreview, status: SyncRecord["status"], error?: RuleSyncServiceError): SyncRecord {
    const record: SyncRecord = { id: preview.previewId, time: new Date(this.now()).toISOString(), source: { ...preview.source },
      target: { rootId: preview.target.rootId, relativePath: preview.target.relativePath, format: preview.target.format },
      status, ...(error ? { errorCode: error.code, reason: error.message } : {}) };
    const records = this.records.get(sessionId) ?? [];
    records.unshift(record);
    if (records.length > 100) records.length = 100;
    this.records.set(sessionId, records);
    return { ...record, source: { ...record.source }, target: { ...record.target } };
  }
}
