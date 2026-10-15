import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { EvaluationCheckDefinition, EvaluationCheckResult } from "@skillstudio/contracts";

function within(root: string, relative: string): string | null {
  if (!relative || path.isAbsolute(relative)) return null;
  const candidate = path.resolve(root, relative);
  const offset = path.relative(root, candidate);
  return offset !== ".." && !offset.startsWith(`..${path.sep}`) && !path.isAbsolute(offset) ? candidate : null;
}

async function fileHash(root: string, relative: string): Promise<string | null> {
  const candidate = within(root, relative);
  if (!candidate) return null;
  try {
    const canonical = await realpath(candidate);
    const rootCanonical = await realpath(root);
    const offset = path.relative(rootCanonical, canonical);
    if (offset === ".." || offset.startsWith(`..${path.sep}`) || path.isAbsolute(offset)) return null;
    const metadata = await lstat(candidate);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 20 * 1024 * 1024) return null;
    return createHash("sha256").update(await readFile(candidate)).digest("hex");
  } catch { return null; }
}

async function commandCheck(workDirectory: string, target: string, value: string | undefined): Promise<EvaluationCheckResult["status"]> {
  let args: unknown;
  try { args = JSON.parse(value ?? "[]"); } catch { return "unknown"; }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string" && arg.length <= 2000) || target.trim() === "") return "unknown";
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(target, args as string[], { cwd: workDirectory, shell: false, windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => { child.kill(); if (!settled) { settled = true; resolve("unknown"); } }, 30_000);
    child.once("error", () => { clearTimeout(timer); if (!settled) { settled = true; resolve("unknown"); } });
    child.once("close", (code) => { clearTimeout(timer); if (!settled) { settled = true; resolve(code === 0 ? "passed" : "failed"); } });
  });
}

export async function evaluateChecks(checks: EvaluationCheckDefinition[], fixture: string, workDirectory: string, finalAnswer: string): Promise<EvaluationCheckResult[]> {
  const results: EvaluationCheckResult[] = [];
  for (const check of checks) {
    if (check.kind === "answer-contains" || check.kind === "answer-excludes") {
      if (!finalAnswer) results.push({ checkId: check.id, status: "unknown", evidence: "宿主没有返回最终回答。" });
      else {
        const found = finalAnswer.includes(check.value ?? "");
        results.push({ checkId: check.id, status: (check.kind === "answer-contains" ? found : !found) ? "passed" : "failed",
          evidence: `最终回答${check.kind === "answer-contains" ? "包含" : "不包含"} ${JSON.stringify(check.value ?? "")}` });
      }
      continue;
    }
    const file = within(workDirectory, check.target);
    if (check.kind === "command") {
      const status = await commandCheck(workDirectory, check.target, check.value);
      results.push({ checkId: check.id, status, evidence: `${check.target} ${check.value ?? "[]"}` });
      continue;
    }
    if (!file) { results.push({ checkId: check.id, status: "unknown", evidence: "检查路径不在测试副本中。" }); continue; }
    const after = await fileHash(workDirectory, check.target);
    if (check.kind === "file-exists") {
      results.push({ checkId: check.id, status: after === null ? "failed" : "passed", evidence: check.target });
      continue;
    }
    if (check.kind === "file-unchanged") {
      const before = await fileHash(fixture, check.target);
      results.push({ checkId: check.id, status: before === null || after === null ? "unknown" : before === after ? "passed" : "failed", evidence: check.target });
      continue;
    }
    if (after === null) { results.push({ checkId: check.id, status: "unknown", evidence: `无法读取 ${check.target}` }); continue; }
    let content: string;
    try {
      const canonical = await realpath(file);
      const offset = path.relative(await realpath(workDirectory), canonical);
      if (offset === ".." || offset.startsWith(`..${path.sep}`) || path.isAbsolute(offset)) throw new Error("outside workspace");
      content = await readFile(file, "utf8");
    } catch { results.push({ checkId: check.id, status: "unknown", evidence: `无法读取 ${check.target}` }); continue; }
    const found = content.includes(check.value ?? "");
    results.push({ checkId: check.id, status: (check.kind === "text-contains" ? found : !found) ? "passed" : "failed", evidence: `${check.target}: ${JSON.stringify(check.value ?? "")}` });
  }
  return results;
}
