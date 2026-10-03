import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

import { CONTRACT_SCHEMA_VERSION, type CreateRuleRequest, type RuleDetail, type RuleFormat, type RuleRoot, type RuleScanIssue, type RuleScanResult, type RuleSummary, type RuleWriteConflict, type UpdateRuleRequest } from "@skillstudio/contracts";

import { classifyRuleFile, getRuleToolStatus, summarizeRuleContent, type RuleRootDiscoveryProfile } from "./formats.js";
import type { PersistedRootGrant } from "../state/store.js";

const MAX_RULES = 10_000;
const MAX_VISITED_ENTRIES = 50_000;
const MAX_DEPTH = 32;
const MAX_RULE_BYTES = 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

interface RootState {
  root: RuleRoot;
  discoveryProfile: RuleRootDiscoveryProfile;
  dev: bigint;
  ino: bigint;
  rules: Map<string, RuleSummary>;
}

export class RuleRepositoryError extends Error {
  constructor(
    readonly code: "INVALID_REQUEST" | "ROOT_UNAVAILABLE" | "PATH_OUTSIDE_ROOT" | "NOT_FOUND" | "LIMIT_EXCEEDED" | "ALREADY_EXISTS" | "CONFLICT" | "UNSUPPORTED_FILESYSTEM",
    message: string,
    readonly current?: RuleWriteConflict,
  ) {
    super(message);
    this.name = "RuleRepositoryError";
  }
}

export interface RuleRepositoryOptions {
  /** Test seam immediately before listing a validated directory's entries. */
  beforeReadDirectoryForTests?: (directoryPath: string) => void | Promise<void>;
  /** Test seam after the first candidate leaf check, before canonical resolution. */
  afterRootLstatForTests?: (inputPath: string) => void | Promise<void>;
  /** Test seam that runs after path validation and immediately before secure open. */
  beforeSecureOpenForTests?: (filePath: string) => void | Promise<void>;
  /** Test seams around the final publish/replace operations. */
  beforeSyncPublishForTests?: (tempPath: string, filePath: string) => void | Promise<void>;
  beforeSyncLinkForTests?: (tempPath: string, filePath: string) => void | Promise<void>;
  beforeSyncReplaceForTests?: (filePath: string) => void | Promise<void>;
  publishSyncTargetForTests?: typeof link;
  cleanupSyncTempForTests?: typeof unlink;
  replaceSyncTargetForTests?: typeof rename;
}

export interface SyncTargetSnapshot {
  relativePath: string;
  absolutePath: string;
  content: string | null;
  contentVersion: string | null;
}

export interface WriteSyncTargetRequest {
  rootId: string;
  relativeDirectory: string;
  format: RuleFormat;
  content: string;
  expectedVersion: string | null;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function normalizedRelativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function ruleId(canonicalRoot: string, relativePath: string): string {
  return createHash("sha256").update(`${canonicalRoot}${relativePath}`).digest("hex");
}

function contentVersion(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function issue(code: string, message: string, relativePath?: string): RuleScanIssue {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    code,
    message,
    ...(relativePath === undefined ? {} : { relativePath }),
  };
}

function sameFileIdentity(first: { dev: number | bigint; ino: number | bigint }, second: { dev: number | bigint; ino: number | bigint }): boolean {
  return String(first.dev) === String(second.dev) && String(first.ino) === String(second.ino);
}

export interface RootRestoreReport {
  verifiedRootIds: Set<string>;
  temporarilyUnavailable: PersistedRootGrant[];
  revokedRootIds: string[];
}

function sameCanonicalPath(first: string, second: string): boolean {
  const left = path.resolve(first);
  const right = path.resolve(second);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Opens one exact pathname without following its final link, then verifies that
 * the descriptor is the same regular file that was validated under the root.
 * Once the descriptor is verified, later pathname swaps cannot alter its bytes.
 */
async function readRuleContent(root: string, filePath: string, beforeOpen?: RuleRepositoryOptions["beforeSecureOpenForTests"]): Promise<{ content: string; canonicalFile: string }> {
  let initialStat: Awaited<ReturnType<typeof lstat>>;
  let initialCanonicalFile: string;
  try {
    initialStat = await lstat(filePath);
    initialCanonicalFile = await realpath(filePath);
  } catch {
    throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件已移动或无法安全验证。");
  }
  if (!initialStat.isFile() || initialStat.isSymbolicLink() || !isWithinRoot(root, initialCanonicalFile)) {
    throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件不在授权目录内。");
  }
  if (initialStat.size > MAX_RULE_BYTES) throw new RuleRepositoryError("LIMIT_EXCEEDED", "规则文件超过 1 MiB。");

  await beforeOpen?.(filePath);

  let handle;
  try {
    const noFollow = process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number"
      ? constants.O_NOFOLLOW
      : 0;
    handle = await open(filePath, constants.O_RDONLY | noFollow);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件在打开时变为符号链接。");
    throw error;
  }
  try {
    const descriptorStat = await handle.stat();
    let currentCanonicalFile: string;
    let currentPathStat: Awaited<ReturnType<typeof lstat>>;
    try {
      currentCanonicalFile = await realpath(filePath);
      currentPathStat = await lstat(filePath);
    } catch {
      throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件在打开后发生替换。");
    }
    if (
      !descriptorStat.isFile() ||
      !currentPathStat.isFile() ||
      currentPathStat.isSymbolicLink() ||
      !isWithinRoot(root, currentCanonicalFile) ||
      !sameFileIdentity(initialStat, descriptorStat) ||
      !sameFileIdentity(descriptorStat, currentPathStat)
    ) {
      throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件在安全读取期间发生替换。");
    }
    if (descriptorStat.size > MAX_RULE_BYTES) {
      throw new RuleRepositoryError("LIMIT_EXCEEDED", "规则文件超过 1 MiB。");
    }

    const buffer = Buffer.alloc(MAX_RULE_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    if (bytesRead > MAX_RULE_BYTES) {
      throw new RuleRepositoryError("LIMIT_EXCEEDED", "规则文件超过 1 MiB。");
    }
    return {
      content: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead)),
      canonicalFile: initialCanonicalFile,
    };
  } finally {
    await handle.close();
  }
}

/** Authorized local rule index with profile-specific discovery and safe editing. */
export class RuleRepository {
  private readonly roots = new Map<string, RootState>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly options: RuleRepositoryOptions = {}) {}

  listRoots(): RuleRoot[] {
    return [...this.roots.values()].map(({ root }) => ({ ...root }));
  }

  exportRootGrants(): PersistedRootGrant[] {
    return [...this.roots.values()].map(({ root, discoveryProfile, dev, ino }) => ({
      id: root.id, path: root.path, profile: discoveryProfile, dev: String(dev), ino: String(ino),
    }));
  }

  async restoreRoots(grants: PersistedRootGrant[]): Promise<Set<string>> {
    return (await this.restoreRootsDetailed(grants)).verifiedRootIds;
  }

  async restoreRootsDetailed(grants: PersistedRootGrant[]): Promise<RootRestoreReport> {
    const verifiedRootIds = new Set<string>();
    const temporarilyUnavailable: PersistedRootGrant[] = [];
    const revokedRootIds: string[] = [];
    for (const grant of grants) {
      if (!path.isAbsolute(grant.path) || !/^\d+$/.test(grant.dev) || !/^\d+$/.test(grant.ino)) {
        this.roots.delete(grant.id);
        revokedRootIds.push(grant.id);
        continue;
      }
      let current;
      try {
        current = await lstat(grant.path, { bigint: true });
      } catch (error) {
        this.roots.delete(grant.id);
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EIO") {
          temporarilyUnavailable.push(grant);
        } else {
          revokedRootIds.push(grant.id);
        }
        continue;
      }
      if (!current.isDirectory() || current.isSymbolicLink()) {
        this.roots.delete(grant.id);
        revokedRootIds.push(grant.id);
        continue;
      }
      let canonicalPath: string;
      try {
        canonicalPath = await realpath(grant.path);
      } catch (error) {
        this.roots.delete(grant.id);
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EIO") temporarilyUnavailable.push(grant);
        else revokedRootIds.push(grant.id);
        continue;
      }
      if (!sameCanonicalPath(canonicalPath, grant.path)
        || !sameFileIdentity(current, { dev: BigInt(grant.dev), ino: BigInt(grant.ino) })) {
        this.roots.delete(grant.id);
        revokedRootIds.push(grant.id);
        continue;
      }
      if (this.roots.has(grant.id)) {
        try {
          const scan = await this.scan(grant.id);
          if (scan.issues.some(({ code, relativePath }) => code === "UNREADABLE_DIRECTORY" && relativePath === ".")) {
            this.roots.delete(grant.id);
            temporarilyUnavailable.push(grant);
          } else verifiedRootIds.add(grant.id);
        } catch {
          this.roots.delete(grant.id);
          temporarilyUnavailable.push(grant);
        }
        continue;
      }
      const root: RuleRoot = { schemaVersion: CONTRACT_SCHEMA_VERSION, id: grant.id, path: grant.path };
      const state: RootState = { root, discoveryProfile: grant.profile, dev: BigInt(grant.dev), ino: BigInt(grant.ino), rules: new Map() };
      this.roots.set(root.id, state);
      try {
        const scan = await this.scan(root.id);
        if (scan.issues.some(({ code, relativePath }) => code === "UNREADABLE_DIRECTORY" && relativePath === ".")) {
          this.roots.delete(root.id);
          temporarilyUnavailable.push(grant);
          continue;
        }
        verifiedRootIds.add(root.id);
      } catch {
        this.roots.delete(root.id);
        temporarilyUnavailable.push(grant);
      }
    }
    return { verifiedRootIds, temporarilyUnavailable, revokedRootIds };
  }

  /** Re-scan an explicitly selected, previously restored root without changing its ID/profile.
   * Returns null when the path is not an exact registered root; overlapping roots are never reused.
   */
  async reattachRoot(inputPath: string): Promise<RuleScanResult | null> {
    if (typeof inputPath !== "string" || inputPath.trim() === "" || !path.isAbsolute(inputPath.trim())) {
      throw new RuleRepositoryError("INVALID_REQUEST", "请输入有效的绝对目录路径。");
    }
    const selectedPath = inputPath.trim();
    const normalizedPath = path.resolve(selectedPath);
    const pathKey = process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
    let state = [...this.roots.values()].find(({ root }) => (process.platform === "win32" ? root.path.toLowerCase() : root.path) === pathKey);
    if (state === undefined) {
      // A fresh or unavailable path belongs to the normal addRoot validation
      // path. Resolve existing aliases only to reject them as non-canonical
      // rebind requests, never to attach a prior grant through a new path.
      try {
        const canonicalPath = await realpath(selectedPath);
        state = [...this.roots.values()].find(({ root }) => process.platform === "win32"
          ? root.path.toLowerCase() === canonicalPath.toLowerCase()
          : root.path === canonicalPath);
        if (state === undefined) return null;
        throw new RuleRepositoryError("ROOT_UNAVAILABLE", "所选目录与已授权目录不匹配或无法读取。");
      } catch (error) {
        if (error instanceof RuleRepositoryError) throw error;
        return null;
      }
    }
    try {
      const initial = await lstat(normalizedPath, { bigint: true });
      if (!initial.isDirectory() || initial.isSymbolicLink()) throw new Error("not a real directory");
      const canonicalPath = await realpath(normalizedPath);
      if (!sameCanonicalPath(canonicalPath, selectedPath)) throw new Error("path is not canonical");

      const canonicalStat = await lstat(canonicalPath, { bigint: true });
      const currentPath = await realpath(normalizedPath);
      const current = await lstat(normalizedPath, { bigint: true });
      if (!canonicalStat.isDirectory() || canonicalStat.isSymbolicLink()
        || !current.isDirectory() || current.isSymbolicLink() || !sameCanonicalPath(currentPath, canonicalPath)
        || !sameFileIdentity(initial, state) || !sameFileIdentity(canonicalStat, state)
        || !sameFileIdentity(current, state)) {
        throw new Error("registered directory identity changed");
      }
      const scan = await this.scan(state.root.id);
      if (scan.issues.some(({ code, relativePath }) => code === "UNREADABLE_DIRECTORY" && relativePath === ".")) {
        throw new RuleRepositoryError("ROOT_UNAVAILABLE", "目录不存在或无法读取。");
      }
      return scan;
    } catch (error) {
      if (error instanceof RuleRepositoryError) throw error;
      throw new RuleRepositoryError("ROOT_UNAVAILABLE", "所选目录与已授权目录不匹配或无法读取。");
    }
  }

  /** Reactivate a temporarily unavailable grant only when the selected path and filesystem identity still match. */
  async reattachGrant(grant: PersistedRootGrant, inputPath: string): Promise<RuleScanResult | null> {
    if (typeof inputPath !== "string" || !path.isAbsolute(inputPath.trim()) || !sameCanonicalPath(inputPath.trim(), grant.path)) return null;
    let initial;
    let canonicalPath: string;
    try {
      initial = await lstat(inputPath.trim(), { bigint: true });
      if (!initial.isDirectory() || initial.isSymbolicLink()) return null;
      canonicalPath = await realpath(inputPath.trim());
    } catch {
      return null;
    }
    if (!sameCanonicalPath(canonicalPath, grant.path)
      || !sameFileIdentity(initial, { dev: BigInt(grant.dev), ino: BigInt(grant.ino) })) return null;
    const current = await lstat(canonicalPath, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || !sameFileIdentity(current, initial)) return null;
    const existing = this.roots.get(grant.id);
    if (existing !== undefined) return this.reattachRoot(inputPath);
    for (const { root } of this.roots.values()) {
      if (isWithinRoot(root.path, canonicalPath) || isWithinRoot(canonicalPath, root.path)) {
        throw new RuleRepositoryError("INVALID_REQUEST", "该目录与已登记的根目录重复或重叠。");
      }
    }
    const root: RuleRoot = { schemaVersion: CONTRACT_SCHEMA_VERSION, id: grant.id, path: grant.path };
    this.roots.set(root.id, { root, discoveryProfile: grant.profile, dev: BigInt(grant.dev), ino: BigInt(grant.ino), rules: new Map() });
    try {
      const scan = await this.scan(root.id);
      if (scan.issues.some(({ code, relativePath }) => code === "UNREADABLE_DIRECTORY" && relativePath === ".")) {
        throw new RuleRepositoryError("ROOT_UNAVAILABLE", "目录不存在或无法读取。");
      }
      return scan;
    } catch (error) {
      this.roots.delete(root.id);
      if (error instanceof RuleRepositoryError) throw error;
      throw new RuleRepositoryError("ROOT_UNAVAILABLE", "目录不存在或无法读取。");
    }
  }

  async addRoot(inputPath: string, discoveryProfile: RuleRootDiscoveryProfile = "project"): Promise<RuleScanResult> {
    if (!["project", "claude-user", "codex-user", "agent-skills-user", "trae-user", "workbuddy-user", "deepseek-harness-user"].includes(discoveryProfile)) {
      throw new RuleRepositoryError("INVALID_REQUEST", "规则目录发现配置无效。");
    }
    if (typeof inputPath !== "string" || inputPath.trim() === "" || !path.isAbsolute(inputPath)) {
      throw new RuleRepositoryError("INVALID_REQUEST", "请输入有效的绝对目录路径。");
    }

    let canonicalPath: string;
    try {
      const selectedPath = inputPath.trim();
      if (discoveryProfile === "project") {
        canonicalPath = await realpath(selectedPath);
        if (!(await stat(canonicalPath)).isDirectory()) throw new Error("not a directory");
      } else {
        const initial = await lstat(selectedPath);
        if (!initial.isDirectory() || initial.isSymbolicLink()) throw new Error("not a real directory");
        await this.options.afterRootLstatForTests?.(selectedPath);
        canonicalPath = await realpath(selectedPath);
        const canonicalIdentity = await lstat(canonicalPath);
        const currentCanonical = await realpath(selectedPath);
        const current = await lstat(selectedPath);
        if (!canonicalIdentity.isDirectory() || canonicalIdentity.isSymbolicLink()
          || !current.isDirectory() || current.isSymbolicLink()
          || currentCanonical !== canonicalPath
          || !sameFileIdentity(initial, canonicalIdentity) || !sameFileIdentity(initial, current)) {
          throw new Error("candidate directory changed");
        }
      }
    } catch {
      throw new RuleRepositoryError("ROOT_UNAVAILABLE", "目录不存在或无法读取。");
    }

    for (const { root } of this.roots.values()) {
      if (isWithinRoot(root.path, canonicalPath) || isWithinRoot(canonicalPath, root.path)) {
        throw new RuleRepositoryError("INVALID_REQUEST", "该目录与已登记的根目录重复或重叠。");
      }
    }

    const canonicalStat = await lstat(canonicalPath, { bigint: true });
    const root: RuleRoot = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: randomUUID(),
      path: canonicalPath,
    };
    this.roots.set(root.id, { root, discoveryProfile, dev: canonicalStat.dev, ino: canonicalStat.ino, rules: new Map() });
    try {
      const scan = await this.scan(root.id);
      if (scan.issues.some(({ code, relativePath }) => code === "UNREADABLE_DIRECTORY" && relativePath === ".")) {
        throw new RuleRepositoryError("ROOT_UNAVAILABLE", "目录不存在或无法读取。");
      }
      return scan;
    } catch (error) {
      // Initial discovery is part of registration; a failed scan must not
      // retain an authorization that the caller never received an ID for.
      this.roots.delete(root.id);
      throw error;
    }
  }

  async removeRoot(id: string): Promise<void> {
    if (!this.roots.delete(id)) throw new RuleRepositoryError("NOT_FOUND", "找不到该目录。");
  }

  async scan(rootId: string): Promise<RuleScanResult> {
    const state = this.roots.get(rootId);
    if (state === undefined) throw new RuleRepositoryError("NOT_FOUND", "找不到该目录。");

    // A root itself may have been replaced since it was registered.
    try {
      const currentRoot = await realpath(state.root.path);
      const current = await lstat(state.root.path, { bigint: true });
      if (currentRoot !== state.root.path || !current.isDirectory() || current.isSymbolicLink()
        || !sameFileIdentity(current, state)) {
        throw new Error("root changed");
      }
    } catch {
      throw new RuleRepositoryError("ROOT_UNAVAILABLE", "目录已移动或无法读取。");
    }

    const rules = new Map<string, RuleSummary>();
    const issues: RuleScanIssue[] = [];
    const pending: Array<{ directory: string; depth: number }> = [{ directory: state.root.path, depth: 0 }];
    let visited = 0;

    while (pending.length > 0 && rules.size < MAX_RULES) {
      const current = pending.pop();
      if (current === undefined) break;
      const currentRelativePath = normalizedRelativePath(state.root.path, current.directory) || ".";
      if (current.depth > MAX_DEPTH) {
        issues.push(issue("MAX_DEPTH", "目录层级超过扫描上限。", currentRelativePath));
        continue;
      }

      let canonicalDirectory: string;
      try {
        const directoryStat = await lstat(current.directory);
        canonicalDirectory = await realpath(current.directory);
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || !isWithinRoot(state.root.path, canonicalDirectory)) {
          issues.push(issue("PATH_OUTSIDE_ROOT", "目录不在授权根目录内，已跳过。", currentRelativePath));
          continue;
        }
      } catch {
        issues.push(issue("UNREADABLE_DIRECTORY", "目录不可读取，已跳过。", currentRelativePath));
        continue;
      }

      let entries;
      try {
        await this.options.beforeReadDirectoryForTests?.(canonicalDirectory);
        entries = await readdir(canonicalDirectory, { withFileTypes: true });
      } catch {
        issues.push(issue("UNREADABLE_DIRECTORY", "目录不可读取，已跳过。", currentRelativePath));
        continue;
      }

      visited += entries.length;
      if (visited > MAX_VISITED_ENTRIES) {
        issues.push(issue("MAX_ENTRIES", "目录项数量超过扫描上限。", currentRelativePath));
        break;
      }

      for (const entry of entries) {
        const entryPath = path.join(canonicalDirectory, entry.name);
        if (entry.isSymbolicLink()) continue;

        if (entry.isDirectory()) {
          if (SKIPPED_DIRECTORIES.has(entry.name.toLocaleLowerCase())) continue;
          if (!shouldVisitDirectory(normalizedRelativePath(state.root.path, entryPath), state.discoveryProfile)) continue;
          pending.push({ directory: entryPath, depth: current.depth + 1 });
          continue;
        }

        const relativePath = normalizedRelativePath(state.root.path, entryPath);
        const format = entry.isFile() ? classifyRuleFile(entry.name, relativePath, state.discoveryProfile) : null;
        if (format === null) continue;
        try {
          const read = await readRuleContent(state.root.path, entryPath, this.options.beforeSecureOpenForTests);
          const metadata = summarizeRuleContent(format, read.content, path.basename(path.dirname(read.canonicalFile)));
          const id = ruleId(state.root.path, relativePath);
          rules.set(id, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            id,
            rootId,
            relativePath,
            fileName: entry.name,
            format,
            title: metadata.title,
            summary: metadata.summary,
            contentVersion: contentVersion(read.content),
            toolStatus: getRuleToolStatus(format),
          });
        } catch {
          issues.push(issue("UNREADABLE_FILE", "规则文件不可读取，已跳过。", relativePath));
        }

        if (rules.size >= MAX_RULES) {
          issues.push(issue("MAX_RULES", `规则数量达到 ${MAX_RULES} 项扫描上限。`, "."));
          break;
        }
      }
    }

    state.rules = rules;
    return { root: { ...state.root }, rules: [...rules.values()].sort(compareRules), issues };
  }

  listRules(options: { query?: string; rootId?: string; format?: RuleFormat } = {}): RuleSummary[] {
    const query = options.query?.trim().toLocaleLowerCase();
    return [...this.roots.values()]
      .filter(({ root }) => options.rootId === undefined || root.id === options.rootId)
      .flatMap(({ rules }) => [...rules.values()])
      .filter((rule) => options.format === undefined || rule.format === options.format)
      .filter((rule) => query === undefined || query === "" || `${rule.title}\n${rule.summary}\n${rule.relativePath}`.toLocaleLowerCase().includes(query))
      .map((rule) => ({ ...rule }))
      .sort(compareRules);
  }

  async getRule(id: string): Promise<RuleDetail> {
    for (const state of this.roots.values()) {
      const rule = state.rules.get(id);
      if (rule === undefined) continue;

      const filePath = path.join(state.root.path, ...rule.relativePath.split("/"));
      try {
        const currentRoot = await assertRootAvailable(state.root.path, state);
        if (currentRoot !== state.root.path) {
          throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件已移动到授权目录之外。");
        }
        const format = await assertRuleLocation(state, rule, filePath);
        const read = await readRuleContent(state.root.path, filePath, this.options.beforeSecureOpenForTests);
        const metadata = summarizeRuleContent(format, read.content, path.basename(path.dirname(read.canonicalFile)));
        return {
          ...rule,
          fileName: path.basename(read.canonicalFile),
          format,
          title: metadata.title,
          summary: metadata.summary,
          contentVersion: contentVersion(read.content),
          toolStatus: getRuleToolStatus(format),
          content: read.content,
        };
      } catch (error) {
        if (error instanceof RuleRepositoryError) throw error;
        throw new RuleRepositoryError("ROOT_UNAVAILABLE", "规则文件已移动或无法读取，请重新扫描目录。");
      }
    }
    throw new RuleRepositoryError("NOT_FOUND", "找不到该规则，请重新扫描目录。");
  }

  async inspectSyncTarget(rootId: string, relativeDirectory: string, format: RuleFormat): Promise<SyncTargetSnapshot> {
    if (format !== "skill" && format !== "claude" && format !== "agents") {
      throw new RuleRepositoryError("INVALID_REQUEST", "规则格式无效。");
    }
    const state = this.roots.get(rootId);
    if (state === undefined) throw new RuleRepositoryError("NOT_FOUND", "找不到该规则根目录。");

    const segments = validateRelativeDirectory(relativeDirectory);
    assertWriteTargetClassification(state, segments, format);
    const root = await assertRootAvailable(state.root.path, state);
    let directory = root;
    let missingParent = false;
    for (const segment of segments) {
      directory = path.join(directory, segment);
      if (missingParent) continue;
      try {
        await lstat(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          missingParent = true;
          continue;
        }
        throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "目标目录无法安全验证。");
      }
      await assertSafeDirectory(root, directory);
    }

    const absolutePath = path.join(directory, fileNameForFormat(format));
    const relativePath = normalizedRelativePath(root, absolutePath);
    if (missingParent) return { relativePath, absolutePath, content: null, contentVersion: null };
    try {
      await lstat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { relativePath, absolutePath, content: null, contentVersion: null };
      }
      throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "目标规则文件无法安全验证。");
    }
    const read = await readRuleContent(root, absolutePath, this.options.beforeSecureOpenForTests);
    return { relativePath, absolutePath, content: read.content, contentVersion: contentVersion(read.content) };
  }

  async writeSyncTarget(request: WriteSyncTargetRequest): Promise<RuleDetail> {
    validateContent(request.content);
    if (request.format !== "skill" && request.format !== "claude" && request.format !== "agents") {
      throw new RuleRepositoryError("INVALID_REQUEST", "规则格式无效。");
    }
    if (request.expectedVersion !== null && (
      typeof request.expectedVersion !== "string" || request.expectedVersion.length === 0 || request.expectedVersion.length > 200
    )) {
      throw new RuleRepositoryError("INVALID_REQUEST", "规则版本无效。");
    }
    const state = this.roots.get(request.rootId);
    if (state === undefined) throw new RuleRepositoryError("NOT_FOUND", "找不到该规则根目录。");
    const segments = validateRelativeDirectory(request.relativeDirectory);
    assertWriteTargetClassification(state, segments, request.format);
    const fileName = fileNameForFormat(request.format);
    const filePath = path.join(state.root.path, ...segments, fileName);

    return this.withWriteLock(filePath, async () => {
      const root = await assertRootAvailable(state.root.path, state);
      const initial = await this.inspectSyncTarget(request.rootId, request.relativeDirectory, request.format);
      if (initial.contentVersion !== request.expectedVersion) throw syncTargetConflict(initial);

      let directory = root;
      if (request.expectedVersion === null) {
        for (const segment of segments) {
          directory = path.join(directory, segment);
          try {
            await mkdir(directory);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
              throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "无法在授权目录内创建目标目录。");
            }
          }
          await assertSafeDirectory(root, directory);
        }
      } else {
        for (const segment of segments) {
          directory = path.join(directory, segment);
          await assertSafeDirectory(root, directory);
        }
      }
      const latest = await this.inspectSyncTarget(request.rootId, request.relativeDirectory, request.format);
      if (latest.contentVersion !== request.expectedVersion) throw syncTargetConflict(latest);

      const tempPath = path.join(directory, `.skillstudio-${randomUUID()}.tmp`);
      let tempCreated = false;
      try {
        const handle = await open(tempPath, "wx", 0o600);
        tempCreated = true;
        try {
          await handle.writeFile(request.content, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }

        await assertRootAvailable(root, state);
        let checkedParent = root;
        for (const segment of segments) {
          checkedParent = path.join(checkedParent, segment);
          await assertSafeDirectory(root, checkedParent);
        }
        if (request.expectedVersion === null) {
          await this.options.beforeSyncPublishForTests?.(tempPath, filePath);
        } else {
          await this.options.beforeSyncReplaceForTests?.(filePath);
        }
        const beforePublish = await this.inspectSyncTarget(request.rootId, request.relativeDirectory, request.format);
        if (beforePublish.contentVersion !== request.expectedVersion) throw syncTargetConflict(beforePublish);

        if (request.expectedVersion === null) {
          await this.options.beforeSyncLinkForTests?.(tempPath, filePath);
          try {
            // A hard link publishes the complete durable bytes only if the
            // destination name is still absent; rename would overwrite it.
            await (this.options.publishSyncTargetForTests ?? link)(tempPath, filePath);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "EEXIST") {
              throw new RuleRepositoryError("CONFLICT", "目标规则已创建，请重新预览。");
            }
            if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS") {
              throw new RuleRepositoryError("UNSUPPORTED_FILESYSTEM", "目标目录所在文件系统不支持硬链接；请改用支持硬链接的已授权规则根目录后重试。");
            }
            throw error;
          }
          // Publication has committed. A failed cleanup can leave a temporary
          // hard link, but must not turn the committed result into a failure.
          tempCreated = false;
          try {
            await (this.options.cleanupSyncTempForTests ?? unlink)(tempPath);
          } catch {
            // The committed target is still safe to re-read and index below.
          }
        } else {
          await (this.options.replaceSyncTargetForTests ?? rename)(tempPath, filePath);
          tempCreated = false;
        }
      } catch (error) {
        if (tempCreated) await unlink(tempPath).catch(() => undefined);
        if (error instanceof RuleRepositoryError) throw error;
        throw new RuleRepositoryError("ROOT_UNAVAILABLE", "规则文件保存失败，原文件保持不变。");
      }

      await assertRootAvailable(root, state);
      for (let index = 0, parent = root; index < segments.length; index += 1) {
        parent = path.join(parent, segments[index]!);
        await assertSafeDirectory(root, parent);
      }
      const saved = await readRuleContent(root, filePath, this.options.beforeSecureOpenForTests);
      const relativePath = normalizedRelativePath(root, filePath);
      const id = ruleId(root, relativePath);
      const summary = summarize(request.rootId, id, relativePath, fileName, request.format, saved.content, path.dirname(saved.canonicalFile));
      state.rules.set(id, summary);
      return { ...summary, content: saved.content };
    });
  }

  async createRule(request: CreateRuleRequest): Promise<RuleDetail> {
    validateContent(request.content);
    if (request.format !== "skill" && request.format !== "claude" && request.format !== "agents") {
      throw new RuleRepositoryError("INVALID_REQUEST", "规则格式无效。");
    }
    const state = this.roots.get(request.rootId);
    if (state === undefined) throw new RuleRepositoryError("NOT_FOUND", "找不到该规则根目录。");

    const relativeDirectory = validateRelativeDirectory(request.relativeDirectory);
    assertWriteTargetClassification(state, relativeDirectory, request.format);
    const root = await assertRootAvailable(state.root.path, state);
    let directory = root;
    for (const segment of relativeDirectory) {
      directory = path.join(directory, segment);
      try {
        await mkdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "无法在授权目录内创建目标目录。");
        }
      }
      await assertSafeDirectory(root, directory);
    }

    const fileName = fileNameForFormat(request.format);
    const filePath = path.join(directory, fileName);
    const relativePath = normalizedRelativePath(root, filePath);
    const id = ruleId(root, relativePath);
    const content = request.content;
    let handle;
    try {
      handle = await open(filePath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new RuleRepositoryError("ALREADY_EXISTS", "目标规则文件已存在，不会覆盖。");
      }
      throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "无法在授权目录内创建规则文件。");
    }
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } catch {
      await handle.close();
      await unlink(filePath).catch(() => undefined);
      throw new RuleRepositoryError("ROOT_UNAVAILABLE", "规则文件未能完整写入。");
    }
    await handle.close();

    try {
      await assertSafeDirectory(root, directory);
      const read = await readRuleContent(root, filePath, this.options.beforeSecureOpenForTests);
      const summary = summarize(request.rootId, id, relativePath, fileName, request.format, read.content, directory);
      state.rules.set(id, summary);
      return { ...summary, content: read.content };
    } catch (error) {
      // The newly created file is intentionally retained if a post-write safety
      // check fails; deleting by pathname could follow an attacker replacement.
      if (error instanceof RuleRepositoryError) throw error;
      throw new RuleRepositoryError("ROOT_UNAVAILABLE", "已创建的规则文件无法安全复核。");
    }
  }

  async updateRule(id: string, request: UpdateRuleRequest): Promise<RuleDetail> {
    validateContent(request.content);
    if (typeof request.baseVersion !== "string" || request.baseVersion.length === 0 || request.baseVersion.length > 200) {
      throw new RuleRepositoryError("INVALID_REQUEST", "规则版本无效。");
    }

    const state = [...this.roots.values()].find((candidate) => candidate.rules.has(id));
    if (state === undefined) throw new RuleRepositoryError("NOT_FOUND", "找不到该规则，请重新扫描目录。");
    const initial = state.rules.get(id)!;
    const filePath = path.join(state.root.path, ...initial.relativePath.split("/"));
    return this.withWriteLock(filePath, async () => {
      const root = await assertRootAvailable(state.root.path, state);
      await assertRuleLocation(state, initial, filePath);
      const current = await readRuleContent(root, filePath, this.options.beforeSecureOpenForTests);
      const version = contentVersion(current.content);
      if (version !== request.baseVersion) {
        throw new RuleRepositoryError("CONFLICT", "磁盘规则已变化，请检查最新内容后再继续。", {
          contentVersion: version,
          content: current.content,
        });
      }

      const directory = path.dirname(filePath);
      await assertSafeDirectory(root, directory);
      const tempPath = path.join(directory, `.skillstudio-${randomUUID()}.tmp`);
      let tempCreated = false;
      try {
        const handle = await open(tempPath, "wx", 0o600);
        tempCreated = true;
        try {
          await handle.writeFile(request.content, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }

        // Check again after the temporary file is durable, immediately before
        // replacement, so external edits made during the write are detected.
        await assertRootAvailable(root, state);
        await assertSafeDirectory(root, directory);
        await assertRuleLocation(state, initial, filePath);
        const latest = await readRuleContent(root, filePath, this.options.beforeSecureOpenForTests);
        const latestVersion = contentVersion(latest.content);
        if (latestVersion !== request.baseVersion) {
          throw new RuleRepositoryError("CONFLICT", "磁盘规则已变化，请检查最新内容后再继续。", {
            contentVersion: latestVersion,
            content: latest.content,
          });
        }
        await rename(tempPath, filePath);
        tempCreated = false;
      } catch (error) {
        if (tempCreated) await unlink(tempPath).catch(() => undefined);
        if (error instanceof RuleRepositoryError) throw error;
        throw new RuleRepositoryError("ROOT_UNAVAILABLE", "规则文件保存失败，原文件保持不变。");
      }

      const format = await assertRuleLocation(state, initial, filePath);
      const saved = await readRuleContent(root, filePath, this.options.beforeSecureOpenForTests);
      const summary = summarize(initial.rootId, id, initial.relativePath, path.basename(saved.canonicalFile), format, saved.content, path.dirname(saved.canonicalFile));
      state.rules.set(id, summary);
      return { ...summary, content: saved.content };
    });
  }

  private async withWriteLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.writes.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.writes.get(key) === tail) this.writes.delete(key);
    }
  }
}

function shouldVisitDirectory(relativePath: string, profile: RuleRootDiscoveryProfile): boolean {
  if (profile === "project") {
    if (relativePath === ".trae") return true;
    if (relativePath.startsWith(".trae/")) {
      const segments = relativePath.split("/");
      return segments[1] === "rules" && segments.length <= 5;
    }
    if (relativePath === ".qoder") return true;
    if (relativePath.startsWith(".qoder/")) return relativePath === ".qoder/rules";
    return true;
  }
  if (profile === "codex-user" || profile === "trae-user") return false;
  if (profile === "workbuddy-user") return relativePath === "skills" || relativePath.startsWith("skills/") || relativePath === "rules" || relativePath.startsWith("rules/");
  return relativePath === "skills" || relativePath.startsWith("skills/") || (profile === "claude-user" && relativePath === "rules");
}

/** Fixed-name targets must retain their requested format in this discovery profile. */
function assertWriteTargetClassification(state: RootState, directorySegments: string[], format: RuleFormat): void {
  const fileName = fileNameForFormat(format);
  const relativePath = [...directorySegments, fileName].join("/");
  if (classifyRuleFile(fileName, relativePath, state.discoveryProfile) !== format) {
    throw new RuleRepositoryError("INVALID_REQUEST", "目标位置不支持所选规则格式，请选择该授权根支持的目录和格式。");
  }
}

/** Checks pathname metadata and classification before any content read or write. */
async function assertRuleLocation(state: RootState, rule: RuleSummary, filePath: string): Promise<RuleFormat> {
  let canonicalFile: string;
  try {
    canonicalFile = await realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new RuleRepositoryError("NOT_FOUND", "规则文件已移动或更名，请重新扫描目录。");
    }
    throw error;
  }
  if (!isWithinRoot(state.root.path, canonicalFile)) {
    throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件不在授权目录内。");
  }
  const relativePath = normalizedRelativePath(state.root.path, canonicalFile);
  const format = classifyRuleFile(path.basename(canonicalFile), relativePath, state.discoveryProfile);
  if (format === null || format !== rule.format) {
    throw new RuleRepositoryError("NOT_FOUND", "规则文件位置或格式已不受支持，请重新扫描目录。");
  }
  return format;
}

function validateContent(content: unknown): asserts content is string {
  if (typeof content !== "string") throw new RuleRepositoryError("INVALID_REQUEST", "规则内容必须是文本。");
  if (Buffer.byteLength(content, "utf8") > MAX_RULE_BYTES) throw new RuleRepositoryError("LIMIT_EXCEEDED", "规则内容超过 1 MiB。");
}

function syncTargetConflict(snapshot: SyncTargetSnapshot): RuleRepositoryError {
  return new RuleRepositoryError("CONFLICT", "目标规则已变化，请重新预览。", snapshot.contentVersion === null || snapshot.content === null
    ? undefined
    : { contentVersion: snapshot.contentVersion, content: snapshot.content });
}

function validateRelativeDirectory(value: unknown): string[] {
  if (typeof value !== "string" || value.length === 0) throw new RuleRepositoryError("INVALID_REQUEST", "目标目录无效。");
  if (value === ".") return [];
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value) || value.startsWith("\\\\")) {
    throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "目标目录必须是授权根内的相对路径。");
  }
  const segments = value.split(/[\\/]/);
  const reservedDevice = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || /[<>:"|?*\u0000-\u001f]/.test(segment) || /[. ]$/.test(segment) || reservedDevice.test(segment))) {
    throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "目标目录包含无效或不安全的路径段。");
  }
  return segments;
}

function fileNameForFormat(format: RuleFormat): RuleSummary["fileName"] {
  return format === "skill" ? "SKILL.md" : format === "claude" ? "CLAUDE.md" : "AGENTS.md";
}

async function assertRootAvailable(rootPath: string, identity?: { dev: bigint; ino: bigint }): Promise<string> {
  try {
    const canonical = await realpath(rootPath);
    const rootStat = await lstat(rootPath, { bigint: true });
    if (canonical !== rootPath || !rootStat.isDirectory() || rootStat.isSymbolicLink()
      || (identity !== undefined && !sameFileIdentity(rootStat, identity))) throw new Error("root changed");
    return canonical;
  } catch {
    throw new RuleRepositoryError("ROOT_UNAVAILABLE", "授权目录已移动或无法读取。");
  }
}

async function assertSafeDirectory(root: string, directory: string): Promise<void> {
  try {
    const [canonical, entry] = await Promise.all([realpath(directory), lstat(directory)]);
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isWithinRoot(root, canonical)) {
      throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "目标目录不在授权根目录内。");
    }
  } catch (error) {
    if (error instanceof RuleRepositoryError) throw error;
    throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "目标目录无法安全验证。");
  }
}

function summarize(rootId: string, id: string, relativePath: string, fileName: RuleSummary["fileName"], format: RuleFormat, content: string, directory: string): RuleSummary {
  const metadata = summarizeRuleContent(format, content, path.basename(directory));
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    id,
    rootId,
    relativePath,
    fileName,
    format,
    title: metadata.title,
    summary: metadata.summary,
    contentVersion: contentVersion(content),
    toolStatus: getRuleToolStatus(format),
  };
}

function compareRules(a: RuleSummary, b: RuleSummary): number {
  return a.title.localeCompare(b.title) || a.relativePath.localeCompare(b.relativePath);
}
