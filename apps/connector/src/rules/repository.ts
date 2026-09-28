import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { CONTRACT_SCHEMA_VERSION, type RuleDetail, type RuleFormat, type RuleRoot, type RuleScanIssue, type RuleScanResult, type RuleSummary } from "@skillstudio/contracts";

import { classifyRuleFile, getRuleToolStatus, summarizeRuleContent } from "./formats.js";

const MAX_RULES = 10_000;
const MAX_VISITED_ENTRIES = 50_000;
const MAX_DEPTH = 32;
const MAX_RULE_BYTES = 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

interface RootState {
  root: RuleRoot;
  rules: Map<string, RuleSummary>;
}

export class RuleRepositoryError extends Error {
  constructor(
    readonly code: "INVALID_REQUEST" | "ROOT_UNAVAILABLE" | "PATH_OUTSIDE_ROOT" | "NOT_FOUND" | "LIMIT_EXCEEDED" | "UNSUPPORTED_PLATFORM",
    message: string,
  ) {
    super(message);
    this.name = "RuleRepositoryError";
  }
}

export interface RuleRepositoryOptions {
  /** Test seam that runs after path validation and immediately before secure open. */
  beforeSecureOpenForTests?: (filePath: string) => void | Promise<void>;
}

/** O_NOFOLLOW is not atomically enforced by the Windows Node runtime. */
export const supportsAtomicNoFollow = process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number";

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

function sameFileIdentity(first: { dev: number; ino: number }, second: { dev: number; ino: number }): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

/**
 * Opens one exact pathname without following its final link, then verifies that
 * the descriptor is the same regular file that was validated under the root.
 * Once the descriptor is verified, later pathname swaps cannot alter its bytes.
 */
async function readRuleContent(root: string, filePath: string, beforeOpen?: RuleRepositoryOptions["beforeSecureOpenForTests"]): Promise<{ content: string; canonicalFile: string }> {
  if (!supportsAtomicNoFollow) {
    throw new RuleRepositoryError("UNSUPPORTED_PLATFORM", "当前平台无法原子地拒绝符号链接，已拒绝读取规则文件。");
  }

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
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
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

/** Read-only index for the first three supported local rule document formats. */
export class RuleRepository {
  private readonly roots = new Map<string, RootState>();

  constructor(private readonly options: RuleRepositoryOptions = {}) {}

  listRoots(): RuleRoot[] {
    return [...this.roots.values()].map(({ root }) => ({ ...root }));
  }

  async addRoot(inputPath: string): Promise<RuleScanResult> {
    if (typeof inputPath !== "string" || inputPath.trim() === "" || !path.isAbsolute(inputPath)) {
      throw new RuleRepositoryError("INVALID_REQUEST", "请输入有效的绝对目录路径。");
    }

    let canonicalPath: string;
    try {
      canonicalPath = await realpath(inputPath.trim());
      if (!(await stat(canonicalPath)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new RuleRepositoryError("ROOT_UNAVAILABLE", "目录不存在或无法读取。");
    }

    for (const { root } of this.roots.values()) {
      if (isWithinRoot(root.path, canonicalPath) || isWithinRoot(canonicalPath, root.path)) {
        throw new RuleRepositoryError("INVALID_REQUEST", "该目录与已登记的根目录重复或重叠。");
      }
    }

    const root: RuleRoot = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: randomUUID(),
      path: canonicalPath,
    };
    this.roots.set(root.id, { root, rules: new Map() });
    return this.scan(root.id);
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
      if (currentRoot !== state.root.path || !(await lstat(state.root.path)).isDirectory()) {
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
          pending.push({ directory: entryPath, depth: current.depth + 1 });
          continue;
        }

        const format = entry.isFile() ? classifyRuleFile(entry.name) : null;
        if (format === null) continue;
        const relativePath = normalizedRelativePath(state.root.path, entryPath);
        try {
          const read = await readRuleContent(state.root.path, entryPath, this.options.beforeSecureOpenForTests);
          const metadata = summarizeRuleContent(format, read.content, path.basename(path.dirname(read.canonicalFile)));
          const id = ruleId(state.root.path, relativePath);
          rules.set(id, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            id,
            rootId,
            relativePath,
            fileName: entry.name as RuleSummary["fileName"],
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
        const currentRoot = await realpath(state.root.path);
        if (currentRoot !== state.root.path) {
          throw new RuleRepositoryError("PATH_OUTSIDE_ROOT", "规则文件已移动到授权目录之外。");
        }
        const read = await readRuleContent(state.root.path, filePath, this.options.beforeSecureOpenForTests);
        const format = classifyRuleFile(path.basename(read.canonicalFile));
        if (format === null) throw new RuleRepositoryError("NOT_FOUND", "规则文件格式已不受支持，请重新扫描目录。");
        const metadata = summarizeRuleContent(format, read.content, path.basename(path.dirname(read.canonicalFile)));
        return {
          ...rule,
          fileName: path.basename(read.canonicalFile) as RuleDetail["fileName"],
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
}

function compareRules(a: RuleSummary, b: RuleSummary): number {
  return a.title.localeCompare(b.title) || a.relativePath.localeCompare(b.relativePath);
}
