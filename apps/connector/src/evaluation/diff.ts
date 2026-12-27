import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { EvaluationFileDiff } from "@skillstudio/contracts";

const MAX_DIFF_FILES = 20;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_DIFF_BYTES = 200 * 1024;
const MAX_LCS_CELLS = 250_000;
const CONTEXT_LINES = 3;

function safeRelative(root: string, relative: string): string | null {
  if (!relative || path.isAbsolute(relative) || /^[a-zA-Z]:/.test(relative)) return null;
  const segments = relative.split(/[\\/]/);
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\0"))) return null;
  const candidate = path.resolve(root, ...segments);
  const offset = path.relative(root, candidate);
  return offset !== ".." && !offset.startsWith(`..${path.sep}`) && !path.isAbsolute(offset) ? candidate : null;
}

type ReadOutcome = { kind: "missing" } | { kind: "oversized" } | { kind: "binary" } | { kind: "text"; content: string } | { kind: "unsafe" };

async function readBoundedFile(root: string, relative: string): Promise<ReadOutcome> {
  const candidate = safeRelative(root, relative);
  if (!candidate) return { kind: "unsafe" };
  try {
    const metadata = await lstat(candidate);
    if (metadata.isSymbolicLink() || !metadata.isFile()) return { kind: "unsafe" };
    const canonicalRoot = await realpath(root);
    const canonicalFile = await realpath(candidate);
    const offset = path.relative(canonicalRoot, canonicalFile);
    if (offset === ".." || offset.startsWith(`..${path.sep}`) || path.isAbsolute(offset)) return { kind: "unsafe" };
    if (metadata.size > MAX_FILE_BYTES) return { kind: "oversized" };
    const buffer = await readFile(candidate);
    if (buffer.includes(0)) return { kind: "binary" };
    return { kind: "text", content: buffer.toString("utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unsafe" };
  }
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

interface DiffOp { kind: "same" | "removed" | "added"; text: string }

function diffLines(before: string[], after: string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > prefix && afterEnd > prefix && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  const midBefore = before.slice(prefix, beforeEnd);
  const midAfter = after.slice(prefix, afterEnd);
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: "same", text: before[i]! });

  if (midBefore.length === 0 || midAfter.length === 0 || midBefore.length * midAfter.length > MAX_LCS_CELLS) {
    for (const line of midBefore) ops.push({ kind: "removed", text: line });
    for (const line of midAfter) ops.push({ kind: "added", text: line });
  } else {
    const rows = midBefore.length;
    const cols = midAfter.length;
    const dp = new Int32Array((rows + 1) * (cols + 1));
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        dp[i * (cols + 1) + j] = midBefore[i] === midAfter[j]
          ? dp[(i + 1) * (cols + 1) + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * (cols + 1) + j]!, dp[i * (cols + 1) + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: "same", text: midBefore[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * (cols + 1) + j]! >= dp[i * (cols + 1) + (j + 1)]!) {
        ops.push({ kind: "removed", text: midBefore[i]! });
        i += 1;
      } else {
        ops.push({ kind: "added", text: midAfter[j]! });
        j += 1;
      }
    }
    while (i < rows) { ops.push({ kind: "removed", text: midBefore[i]! }); i += 1; }
    while (j < cols) { ops.push({ kind: "added", text: midAfter[j]! }); j += 1; }
  }

  for (let i = beforeEnd; i < before.length; i += 1) ops.push({ kind: "same", text: before[i]! });
  return ops;
}

function formatUnifiedDiff(filePath: string, beforeText: string | null, afterText: string | null): string {
  const beforeLines = beforeText === null ? [] : splitLines(beforeText);
  const afterLines = afterText === null ? [] : splitLines(afterText);
  const ops = diffLines(beforeLines, afterLines);
  const oldLabel = beforeText === null ? "/dev/null" : `a/${filePath}`;
  const newLabel = afterText === null ? "/dev/null" : `b/${filePath}`;
  const header = [`--- ${oldLabel}`, `+++ ${newLabel}`];

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.kind !== "same") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return header.join("\n");

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const previous = ranges.at(-1);
    if (previous && start <= previous.end + 1) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }

  const lines: string[] = [...header];
  for (const range of ranges) {
    let oldLine = 1;
    let newLine = 1;
    for (let idx = 0; idx < range.start; idx += 1) {
      const kind = ops[idx]!.kind;
      if (kind !== "added") oldLine += 1;
      if (kind !== "removed") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const op = ops[idx]!;
      if (op.kind === "same") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.text}`);
      } else if (op.kind === "removed") {
        oldCount += 1;
        body.push(`-${op.text}`);
      } else {
        newCount += 1;
        body.push(`+${op.text}`);
      }
    }
    const oldStart = oldCount === 0 ? 0 : oldLine;
    const newStart = newCount === 0 ? 0 : newLine;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    lines.push(...body);
  }
  return lines.join("\n");
}

export async function buildExecutionDiffs(fixtureDirectory: string, workDirectory: string, changedFiles: string[]): Promise<EvaluationFileDiff[]> {
  const results: EvaluationFileDiff[] = [];
  let totalBytes = 0;
  for (const filePath of changedFiles.slice(0, MAX_DIFF_FILES)) {
    const normalized = filePath.split(path.sep).join("/");
    const before = await readBoundedFile(fixtureDirectory, normalized);
    const after = await readBoundedFile(workDirectory, normalized);
    if (before.kind === "unsafe" || after.kind === "unsafe") continue;
    if (before.kind === "oversized" || after.kind === "oversized") {
      results.push({ path: normalized, status: "oversized", diff: "文件超过 256 KiB，已跳过文本 Diff。" });
      continue;
    }
    if (before.kind === "binary" || after.kind === "binary") {
      results.push({ path: normalized, status: "binary", diff: "二进制文件，不支持文本 Diff。" });
      continue;
    }
    if (before.kind === "missing" && after.kind === "missing") continue;

    const status: EvaluationFileDiff["status"] = before.kind === "missing" ? "added"
      : after.kind === "missing" ? "deleted" : "modified";
    const rawDiff = formatUnifiedDiff(
      normalized,
      before.kind === "text" ? before.content : null,
      after.kind === "text" ? after.content : null,
    );
    const remaining = MAX_TOTAL_DIFF_BYTES - totalBytes;
    if (remaining <= 0) break;
    const diff = Buffer.byteLength(rawDiff, "utf8") > remaining
      ? `${rawDiff.slice(0, Math.max(0, remaining - 64))}\n…（Diff 总大小超过 200 KiB，已截断）`
      : rawDiff;
    totalBytes += Buffer.byteLength(diff, "utf8");
    results.push({ path: normalized, status, diff });
  }
  return results;
}
