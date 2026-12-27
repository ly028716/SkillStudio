import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { EvaluationCheckDefinition, EvaluationCheckResult } from "@skillstudio/contracts";

const MAX_COMMAND_OUTPUT_BYTES = 4096;
const MAX_SNIPPET_CHARS = 300;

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

function killCommandTree(child: ChildProcess): void {
  if (!child.pid) { child.kill(); return; }
  if (process.platform === "win32") {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
    killer.once("error", () => { try { child.kill(); } catch { /* Already exited. */ } });
    return;
  }
  try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* Already exited. */ } }
  const forceTimer = setTimeout(() => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } }
  }, 1000);
  forceTimer.unref();
}

function appendBounded(current: Buffer, chunk: Buffer): Buffer {
  if (current.byteLength >= MAX_COMMAND_OUTPUT_BYTES) return current;
  const remaining = MAX_COMMAND_OUTPUT_BYTES - current.byteLength;
  return Buffer.concat([current, chunk.subarray(0, remaining)]);
}

function formatSnippet(stdout: Buffer, stderr: Buffer): string {
  const text = (stderr.byteLength > 0 ? stderr : stdout).toString("utf8").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > MAX_SNIPPET_CHARS ? `${text.slice(0, MAX_SNIPPET_CHARS)}…` : text;
}

async function commandCheck(workDirectory: string, target: string, value: string | undefined): Promise<{ status: EvaluationCheckResult["status"]; detail: string }> {
  let args: unknown;
  try { args = JSON.parse(value ?? "[]"); } catch { return { status: "unknown", detail: "参数不是有效的 JSON 字符串数组" }; }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string" && arg.length <= 2000) || target.trim() === "") {
    return { status: "unknown", detail: "命令或参数无效" };
  }
  return new Promise((resolve) => {
    let settled = false;
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    const child = spawn(target, args as string[], {
      cwd: workDirectory,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); });
    const finish = (status: EvaluationCheckResult["status"], detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, detail });
    };
    const timer = setTimeout(() => {
      killCommandTree(child);
      const snippet = formatSnippet(stdout, stderr);
      finish("unknown", snippet ? `超时 (30s) · ${snippet}` : "超时 (30s)");
    }, 30_000);
    child.once("error", (error) => finish("unknown", `启动失败 · ${error.message}`));
    child.once("close", (code) => {
      const snippet = formatSnippet(stdout, stderr);
      const exitLabel = code === null ? "未返回退出码" : `exit ${code}`;
      finish(code === 0 ? "passed" : "failed", snippet ? `${exitLabel} · ${snippet}` : exitLabel);
    });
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
      const outcome = await commandCheck(workDirectory, check.target, check.value);
      results.push({ checkId: check.id, status: outcome.status, evidence: `${check.target} ${check.value ?? "[]"} · ${outcome.detail}` });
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
