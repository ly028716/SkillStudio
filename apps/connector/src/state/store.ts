import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { SyncRecord } from "@skillstudio/contracts";
import type { RuleRootDiscoveryProfile } from "../rules/formats.js";

const STATE_VERSION = 1;
const MAX_RECORDS_PER_SESSION = 100;
/** Matches the browser session cookie lifetime. */
export const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const SYNC_HISTORY_PERSISTENCE_WARNING = "目标已成功写入，但同步历史未能持久保存。";
const profiles = new Set<RuleRootDiscoveryProfile>([
  "project", "claude-user", "codex-user", "agent-skills-user", "trae-user", "workbuddy-user", "deepseek-harness-user",
]);

export interface PersistedRootGrant { id: string; path: string; profile: RuleRootDiscoveryProfile; dev: string; ino: string }
/** expiresAt is optional only for backwards-compatible v1 snapshots written before server expiry was persisted. */
export interface PersistedSession { id: string; tokenHash: string; rootIds: string[]; expiresAt?: number }
export interface PersistedSyncHistory { sessionId: string; records: SyncRecord[] }
export interface ConnectorStateSnapshot { roots: PersistedRootGrant[]; sessions: PersistedSession[]; syncRecords: PersistedSyncHistory[] }

export function defaultConnectorDataDirectory(home = homedir()): string { return path.join(home, ".skillstudio", "data"); }
export function connectorDataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SKILLSTUDIO_DATA_DIR?.trim();
  return configured ? path.resolve(configured) : defaultConnectorDataDirectory();
}

function emptySnapshot(): ConnectorStateSnapshot { return { roots: [], sessions: [], syncRecords: [] }; }
function isObject(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean { return Object.keys(value).every((key) => allowed.includes(key)); }

function validSyncRecord(value: unknown): value is SyncRecord {
  if (!isObject(value) || !exactKeys(value, ["id", "time", "source", "target", "status", "errorCode", "reason"])
    || typeof value.id !== "string" || typeof value.time !== "string" || !isObject(value.source) || !isObject(value.target)
    || !exactKeys(value.source, ["id", "rootId", "path", "format", "version", "title"])
    || !exactKeys(value.target, ["rootId", "relativePath", "format"])) return false;
  const source = value.source;
  const target = value.target;
  return typeof source.id === "string" && typeof source.rootId === "string" && typeof source.path === "string"
    && (source.format === "skill" || source.format === "claude" || source.format === "agents" || source.format === "tool-rule")
    && typeof source.version === "string" && (source.title === "" || source.title === "[redacted]")
    && typeof target.rootId === "string" && typeof target.relativePath === "string"
    && (target.format === "skill" || target.format === "claude" || target.format === "agents")
    && ["created", "updated", "unchanged", "conflict", "failed"].includes(String(value.status))
    && (value.errorCode === undefined || typeof value.errorCode === "string")
    && (value.reason === undefined || typeof value.reason === "string");
}

function validateSnapshot(value: unknown, now: number): { snapshot: ConnectorStateSnapshot; needsRewrite: boolean } {
  if (!isObject(value) || !exactKeys(value, ["version", "roots", "sessions", "syncRecords"])
    || value.version !== STATE_VERSION || !Array.isArray(value.roots) || !Array.isArray(value.sessions) || !Array.isArray(value.syncRecords)) {
    throw new Error("Connector state is corrupt or uses an unsupported schema version.");
  }
  const roots: PersistedRootGrant[] = [];
  const rootIds = new Set<string>();
  for (const candidate of value.roots) {
    if (!isObject(candidate) || !exactKeys(candidate, ["id", "path", "profile", "dev", "ino"])
      || typeof candidate.id !== "string" || candidate.id.length === 0
      || typeof candidate.path !== "string" || !path.isAbsolute(candidate.path)
      || typeof candidate.profile !== "string" || !profiles.has(candidate.profile as RuleRootDiscoveryProfile)
      || typeof candidate.dev !== "string" || !/^\d+$/.test(candidate.dev)
      || typeof candidate.ino !== "string" || !/^\d+$/.test(candidate.ino)) throw new Error("Connector state contains an invalid root grant.");
    if (rootIds.has(candidate.id)) throw new Error("Connector state contains duplicate root grants.");
    rootIds.add(candidate.id);
    roots.push({ id: candidate.id, path: candidate.path, profile: candidate.profile as RuleRootDiscoveryProfile, dev: candidate.dev, ino: candidate.ino });
  }
  const sessions: PersistedSession[] = [];
  const sessionIds = new Set<string>();
  const hashes = new Set<string>();
  let needsRewrite = false;
  for (const candidate of value.sessions) {
    if (!isObject(candidate) || !exactKeys(candidate, ["id", "tokenHash", "rootIds", "expiresAt"])
      || typeof candidate.id !== "string" || candidate.id.length === 0
      || typeof candidate.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(candidate.tokenHash)
      || (candidate.expiresAt !== undefined && (typeof candidate.expiresAt !== "number" || !Number.isSafeInteger(candidate.expiresAt) || candidate.expiresAt <= 0))
      || !Array.isArray(candidate.rootIds) || candidate.rootIds.length === 0
      || !candidate.rootIds.every((id) => typeof id === "string" && rootIds.has(id))) throw new Error("Connector state contains an invalid session grant.");
    if (sessionIds.has(candidate.id) || hashes.has(candidate.tokenHash) || new Set(candidate.rootIds).size !== candidate.rootIds.length) throw new Error("Connector state contains duplicate session grants.");
    sessionIds.add(candidate.id);
    hashes.add(candidate.tokenHash);
    const expiresAt = candidate.expiresAt ?? now + SESSION_LIFETIME_MS;
    if (candidate.expiresAt === undefined) needsRewrite = true;
    sessions.push({ id: candidate.id, tokenHash: candidate.tokenHash, rootIds: [...candidate.rootIds] as string[], expiresAt });
  }
  const syncRecords: PersistedSyncHistory[] = [];
  const histories = new Set<string>();
  for (const candidate of value.syncRecords) {
    if (!isObject(candidate) || !exactKeys(candidate, ["sessionId", "records"])
      || typeof candidate.sessionId !== "string" || !sessionIds.has(candidate.sessionId)
      || !Array.isArray(candidate.records) || candidate.records.length > MAX_RECORDS_PER_SESSION || !candidate.records.every(validSyncRecord)) {
      throw new Error("Connector state contains invalid sync history.");
    }
    if (histories.has(candidate.sessionId)) throw new Error("Connector state contains duplicate sync history.");
    histories.add(candidate.sessionId);
    syncRecords.push({ sessionId: candidate.sessionId, records: candidate.records.map((record) => ({
      ...record, source: { ...record.source, title: "" }, target: { ...record.target },
      ...(record.reason === undefined ? {} : { reason: record.reason === SYNC_HISTORY_PERSISTENCE_WARNING ? SYNC_HISTORY_PERSISTENCE_WARNING : "同步操作未完成。" }),
    })) });
  }
  const activeSessions = sessions.filter((session) => session.expiresAt! > now);
  if (activeSessions.length !== sessions.length) needsRewrite = true;
  const activeSessionIds = new Set(activeSessions.map(({ id }) => id));
  const activeSyncRecords = syncRecords.filter(({ sessionId }) => activeSessionIds.has(sessionId));
  if (activeSyncRecords.length !== syncRecords.length) needsRewrite = true;
  return { snapshot: { roots, sessions: activeSessions, syncRecords: activeSyncRecords }, needsRewrite };
}

/** Versioned, atomic Connector-local state; never stores rule bodies or session tokens. */
export class ConnectorStateStore {
  readonly filePath: string;
  private state: ConnectorStateSnapshot | undefined;
  private writeTail: Promise<void> = Promise.resolve();

  constructor(readonly directory: string, private readonly now: () => number = Date.now) { this.filePath = path.join(path.resolve(directory), "connector-state.json"); }

  async load(): Promise<ConnectorStateSnapshot> {
    if (this.state) return structuredClone(this.state);
    let raw: string;
    try {
      const metadata = await lstat(this.filePath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("Connector state file is not a regular file.");
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.state = emptySnapshot(); return structuredClone(this.state); }
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error("Connector state is corrupt JSON; refusing to reset authorization."); }
    const validated = validateSnapshot(parsed, this.now());
    this.state = validated.snapshot;
    if (validated.needsRewrite) await this.writeSnapshot(this.state);
    return structuredClone(this.state);
  }

  async save(snapshot: ConnectorStateSnapshot): Promise<void> {
    const { snapshot: next } = validateSnapshot({ version: STATE_VERSION, ...structuredClone(snapshot) }, this.now());
    await this.exclusive(() => this.writeSnapshot(next));
  }

  async update(transform: (current: ConnectorStateSnapshot) => ConnectorStateSnapshot): Promise<void> {
    await this.exclusive(async () => {
      const current = this.state ?? await this.readSnapshot();
      const { snapshot: next } = validateSnapshot({ version: STATE_VERSION, ...structuredClone(transform(structuredClone(current))) }, this.now());
      await this.writeSnapshot(next);
    });
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.writeTail;
    let release!: () => void;
    this.writeTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await operation(); } finally { release(); }
  }

  private async readSnapshot(): Promise<ConnectorStateSnapshot> {
    let raw: string;
    try {
      const metadata = await lstat(this.filePath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("Connector state file is not a regular file.");
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptySnapshot();
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error("Connector state is corrupt JSON; refusing to reset authorization."); }
    const validated = validateSnapshot(parsed, this.now());
    return validated.snapshot;
  }

  private async writeSnapshot(next: ConnectorStateSnapshot): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(this.directory, 0o700);
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    let created = false;
    try {
      const handle = await open(temporary, "wx", 0o600);
      created = true;
      try { await handle.writeFile(JSON.stringify({ version: STATE_VERSION, ...next }), "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temporary, this.filePath);
      created = false;
      // A later directory fsync error must not leave memory describing the old
      // snapshot while the atomically replaced file already contains this one.
      this.state = structuredClone(next);
      if (process.platform !== "win32") {
        const directoryHandle = await open(this.directory, "r");
        try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
      }
    } finally { if (created) await unlink(temporary).catch(() => undefined); }
  }
}
