import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, open, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { EvaluationExecution, EvaluationHost, EvaluationRunGroup, EvaluationUsage } from "@skillstudio/contracts";
import { evaluateChecks } from "./checks.js";
import { resolveSelectedHosts, type PreparedEvaluation } from "./preflight.js";
import type { EvaluationStore } from "./store.js";

function toFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function mergeUsage(current: EvaluationUsage | null | undefined, patch: Partial<EvaluationUsage>, accumulate: boolean): EvaluationUsage {
  const base: EvaluationUsage = current ?? {
    inputTokens: null,
    outputTokens: null,
    cachedInputTokens: null,
    totalTokens: null,
    costUsd: null,
  };
  const combine = (prev: number | null, next: number | null | undefined): number | null => {
    if (next === null || next === undefined) return prev;
    return accumulate && prev !== null ? prev + next : next;
  };
  const inputTokens = combine(base.inputTokens, patch.inputTokens);
  const outputTokens = combine(base.outputTokens, patch.outputTokens);
  const cachedInputTokens = combine(base.cachedInputTokens, patch.cachedInputTokens);
  const costUsd = combine(base.costUsd, patch.costUsd);
  const totalTokens = patch.totalTokens !== undefined && patch.totalTokens !== null
    ? combine(base.totalTokens, patch.totalTokens)
    : inputTokens !== null || outputTokens !== null
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : base.totalTokens;
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens, costUsd };
}

async function fileMap(directory: string, excludeSkill: string): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  async function visit(relative: string): Promise<void> {
    for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      const normalized = name.split(path.sep).join("/");
      if (normalized === `.agents/skills/${excludeSkill}` || normalized === `.claude/skills/${excludeSkill}`) continue;
      const full = path.join(directory, name);
      const stat = await lstat(full);
      if (stat.isDirectory()) { await visit(name); continue; }
      if (stat.isSymbolicLink() || !stat.isFile()) { values.set(normalized, "special"); continue; }
      if (stat.size > 20 * 1024 * 1024) { values.set(normalized, "oversized"); continue; }
      values.set(normalized, createHash("sha256").update(await readFile(full)).digest("hex"));
    }
  }
  await visit("");
  return values;
}

function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key)).sort();
}

const CODEX_READ_COMMAND_PATTERN = /\b(cat|head|tail|sed|less|more|python3?|node|type|Get-Content|readFile|open)\b/i;

export function inspectEvaluationEvent(host: EvaluationHost, line: string, skillName: string, execution: EvaluationExecution): void {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return; }
  if (!event || typeof event !== "object") return;
  const value = event as Record<string, unknown>;
  if (host === "claude-code") {
    if (value.type === "result") {
      if (typeof value.result === "string") execution.finalAnswer = value.result;
      const rawUsage = value.usage as Record<string, unknown> | undefined;
      const inputTokens = toFiniteNumber(rawUsage?.input_tokens);
      const outputTokens = toFiniteNumber(rawUsage?.output_tokens);
      const cachedInputTokens = toFiniteNumber(rawUsage?.cache_read_input_tokens);
      const costUsd = toFiniteNumber(value.total_cost_usd);
      if (inputTokens !== null || outputTokens !== null || cachedInputTokens !== null || costUsd !== null) {
        execution.usage = mergeUsage(execution.usage, { inputTokens, outputTokens, cachedInputTokens, costUsd }, false);
      }
    }
    const message = value.message as { content?: unknown } | undefined;
    if (Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== "object") continue;
        const part = block as Record<string, unknown>;
        if (part.type === "tool_use" && part.name === "Skill" && JSON.stringify(part.input).includes(skillName)) execution.loadEvidence = "observed";
        if (part.type === "tool_use" && part.name === "Read") {
          const input = part.input as { file_path?: unknown } | undefined;
          const readPath = String(input?.file_path ?? "").replaceAll("\\", "/");
          const work = execution.workDirectory.replaceAll("\\", "/");
          if ((readPath.startsWith(`${work}/`) || !path.isAbsolute(readPath)) && readPath.includes(`.claude/skills/${skillName}/SKILL.md`)) execution.loadEvidence = "observed";
        }
      }
    }
  } else {
    const item = value.item as Record<string, unknown> | undefined;
    if (value.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") execution.finalAnswer = item.text;
    if (value.type === "turn.completed") {
      const rawUsage = value.usage as Record<string, unknown> | undefined;
      const inputTokens = toFiniteNumber(rawUsage?.input_tokens);
      const outputTokens = toFiniteNumber(rawUsage?.output_tokens);
      const cachedInputTokens = toFiniteNumber(rawUsage?.cached_input_tokens);
      if (inputTokens !== null || outputTokens !== null || cachedInputTokens !== null) {
        execution.usage = mergeUsage(execution.usage, { inputTokens, outputTokens, cachedInputTokens }, true);
      }
    }
    if ((value.type === "item.started" || value.type === "item.completed") && item?.type === "command_execution" && typeof item.command === "string") {
      const command = item.command.replaceAll("\\", "/");
      const work = execution.workDirectory.replaceAll("\\", "/");
      const hasExternalSkillPath = /(?:[A-Za-z]:\/|\/)[^\s"']*\.agents\/skills\//.test(command) && !command.includes(work);
      if (command.includes(`.agents/skills/${skillName}/SKILL.md`) && CODEX_READ_COMMAND_PATTERN.test(command) && !hasExternalSkillPath) {
        execution.loadEvidence = "observed";
      }
    }
  }
}

async function stopTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child.pid) { child.kill(); return; }
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
      killer.once("error", () => { child.kill(); resolve(); });
      killer.once("close", () => resolve());
    });
    return;
  }
  const pid = child.pid;
  try { process.kill(-pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { return; } }
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => {
      try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } }
      resolve();
    }, 1000);
    force.unref();
    child.once("close", () => { clearTimeout(force); resolve(); });
  });
}

export class EvaluationRunner {
  private readonly active = new Map<string, { child: ChildProcessWithoutNullStreams | null; currentId: string | null; cancel: boolean; canceledIds: Set<string>; done: Promise<EvaluationRunGroup> }>();

  constructor(private readonly store: EvaluationStore, private readonly dataDirectory: string) {}

  async start(prepared: PreparedEvaluation, ownerSessionId: string): Promise<EvaluationRunGroup> {
    const selectedHosts = resolveSelectedHosts(prepared.caseSnapshot);
    if (!prepared.public.ready || selectedHosts.some((host) => !prepared.commands[host])) throw new Error("PREFLIGHT_BLOCKED");
    const allowBash = prepared.caseSnapshot.allowBash === true;
    const invocationMode = prepared.caseSnapshot.invocationMode ?? "explicit";
    const trials = prepared.caseSnapshot.trials ?? 1;
    const modeLabel = invocationMode === "auto" ? "自动触发" : "显式调用";
    const pairs: Array<{ host: EvaluationHost; enabled: boolean; trialIndex: number }> = [];
    for (let trialIndex = 1; trialIndex <= trials; trialIndex += 1) {
      for (const host of selectedHosts) {
        pairs.push({ host, enabled: false, trialIndex });
        pairs.push({ host, enabled: true, trialIndex });
      }
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const groupDirectory = path.join(this.dataDirectory, "evaluation", "runs", id);
    const executions: EvaluationExecution[] = pairs.map(({ host, enabled, trialIndex }) => {
      const executionId = randomUUID();
      const condition = enabled ? "skill" : "baseline";
      const directory = path.join(groupDirectory, `${host}-${condition}-t${trialIndex}-${executionId}`);
      const modelId = host === "codex" ? prepared.caseSnapshot.codexModel : prepared.caseSnapshot.claudeModel;
      return { id: executionId, host, skillEnabled: enabled, trialIndex, status: "queued", startedAt: null, finishedAt: null,
        hostVersion: prepared.commands[host]!.version, modelId,
        configuration: host === "codex"
          ? `模型 ${modelId}；${modeLabel}；隔离用户配置和规则；${prepared.caseSnapshot.writePolicy}`
          : `模型 ${modelId}；${modeLabel}；项目设置源；受限模式；${allowBash ? "文件工具；含 Bash 工具" : "文件工具"}；${prepared.caseSnapshot.writePolicy}`,
        workDirectory: directory, stdoutPath: `${directory}.stdout.jsonl`,
        stderrPath: `${directory}.stderr.txt`, finalAnswer: "", exitCode: null, loadEvidence: "unknown", changedFiles: [], checks: [], error: null,
        durationMs: null, usage: null };
    });
    const group: EvaluationRunGroup = { id, ownerSessionId, caseId: prepared.caseSnapshot.id, caseRevision: prepared.caseSnapshot.revision,
      caseSnapshot: structuredClone(prepared.caseSnapshot), skillDigest: prepared.public.skillDigest,
      fixtureDigest: prepared.public.fixtureDigest, skillSnapshotPath: prepared.skillDirectory,
      fixtureSnapshotPath: prepared.fixtureDirectory, createdAt: now, completedAt: null, status: "queued", executions, reviews: [] };
    await this.store.saveRunGroup(group);
    const done = this.execute(group, prepared).catch(async (error: unknown) => {
      group.status = "interrupted";
      group.completedAt = new Date().toISOString();
      for (const execution of group.executions) if (execution.status === "queued" || execution.status === "running") {
        execution.status = "interrupted";
        execution.error = error instanceof Error ? error.message : "执行服务发生未知错误。";
        execution.finishedAt = group.completedAt;
      }
      await this.store.saveRunGroup(group).catch(() => undefined);
      this.active.delete(id);
      return structuredClone(group);
    });
    this.active.set(id, { child: null, currentId: null, cancel: false, canceledIds: new Set(), done });
    return group;
  }

  async waitForCompletion(groupId: string): Promise<EvaluationRunGroup | null> {
    const state = this.active.get(groupId);
    if (!state) return null;
    return state.done;
  }

  async cancel(ownerSessionId: string, groupId: string): Promise<boolean> {
    if (!this.store.getRunGroup(ownerSessionId, groupId)) return false;
    const state = this.active.get(groupId);
    if (!state) return false;
    state.cancel = true;
    if (state.child) await stopTree(state.child);
    return true;
  }

  async cancelExecution(ownerSessionId: string, groupId: string, executionId: string): Promise<boolean> {
    const group = this.store.getRunGroup(ownerSessionId, groupId);
    const execution = group?.executions.find((item) => item.id === executionId);
    const state = this.active.get(groupId);
    if (!execution || !state || (execution.status !== "queued" && execution.status !== "running")) return false;
    state.canceledIds.add(executionId);
    if (state.currentId === executionId && state.child) await stopTree(state.child);
    return true;
  }

  private async execute(group: EvaluationRunGroup, prepared: PreparedEvaluation): Promise<EvaluationRunGroup> {
    // Allow start() to insert into active map before execute() mutates state.
    await Promise.resolve();
    const state = this.active.get(group.id)!;
    const allowBash = prepared.caseSnapshot.allowBash === true;
    const invocationMode = prepared.caseSnapshot.invocationMode ?? "explicit";
    group.status = "running";
    await this.store.saveRunGroup(group);
    const before = await fileMap(prepared.fixtureDirectory, prepared.skillName);
    for (const execution of group.executions) {
      if (state.cancel || state.canceledIds.has(execution.id)) { execution.status = "canceled"; execution.finishedAt = new Date().toISOString(); await this.store.saveRunGroup(group); continue; }
      const command = prepared.commands[execution.host]!;
      await cp(prepared.fixtureDirectory, execution.workDirectory, { recursive: true, errorOnExist: true, force: false });
      if (execution.skillEnabled) {
        const native = execution.host === "codex" ? ".agents" : ".claude";
        const target = path.join(execution.workDirectory, native, "skills", prepared.skillName);
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await cp(prepared.skillDirectory, target, { recursive: true, errorOnExist: true, force: false });
      }
      execution.status = "running";
      execution.startedAt = new Date().toISOString();
      await this.store.saveRunGroup(group);
      const task = prepared.caseSnapshot.task;
      const prompt = execution.skillEnabled && invocationMode === "explicit"
        ? `${execution.host === "codex" ? "$" : "/"}${prepared.skillName}\n${task}` : task;
      const claudeTools = prepared.caseSnapshot.writePolicy === "read-only"
        ? (allowBash ? "Read,Glob,Grep,Bash" : "Read,Glob,Grep")
        : (allowBash ? "Read,Edit,Write,Glob,Grep,Bash" : "Read,Edit,Write,Glob,Grep");
      const args = execution.host === "codex"
        ? [...command.prefix, "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
          "-m", execution.modelId, "-s", prepared.caseSnapshot.writePolicy === "read-only" ? "read-only" : "workspace-write", "-C", execution.workDirectory, "-"]
        : [...command.prefix, "-p", prompt, "--model", execution.modelId, "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "project", "--restricted",
          "--permission-mode", prepared.caseSnapshot.writePolicy === "read-only" ? "dontAsk" : "acceptEdits", "--permission-prompts", "none",
          "--tools", claudeTools];
      const stdout = await open(execution.stdoutPath, "wx", 0o600);
      const stderr = await open(execution.stderrPath, "wx", 0o600);
      const child = spawn(command.executable, args, { cwd: execution.workDirectory, shell: false, windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_SYNC_SKILLS: "0" } });
      state.child = child;
      state.currentId = execution.id;
      if (state.cancel || state.canceledIds.has(execution.id)) void stopTree(child);
      if (execution.host === "codex") child.stdin.end(prompt); else child.stdin.end();
      let outputBytes = 0;
      let carry = "";
      let timedOut = false;
      let outputLimited = false;
      let logError: string | null = null;
      const timeout = setTimeout(() => { timedOut = true; void stopTree(child); }, prepared.caseSnapshot.timeoutSeconds * 1000);
      const onStdout = async (chunk: Buffer): Promise<void> => {
        outputBytes += chunk.length;
        if (outputBytes > 20 * 1024 * 1024) { outputLimited = true; void stopTree(child); return; }
        await stdout.write(chunk);
        const all = carry + chunk.toString("utf8");
        const lines = all.split(/\r?\n/);
        carry = lines.pop() ?? "";
        for (const line of lines) inspectEvaluationEvent(execution.host, line, prepared.skillName, execution);
      };
      const onStderr = async (chunk: Buffer): Promise<void> => {
        outputBytes += chunk.length;
        if (outputBytes > 20 * 1024 * 1024) { outputLimited = true; void stopTree(child); return; }
        await stderr.write(chunk);
      };
      let stdoutWrite: Promise<void> = Promise.resolve();
      let stderrWrite: Promise<void> = Promise.resolve();
      child.stdout.on("data", (chunk: Buffer) => { stdoutWrite = stdoutWrite.then(() => onStdout(chunk)).catch((error: unknown) => {
        logError = error instanceof Error ? error.message : "标准输出保存失败。"; void stopTree(child);
      }); });
      child.stderr.on("data", (chunk: Buffer) => { stderrWrite = stderrWrite.then(() => onStderr(chunk)).catch((error: unknown) => {
        logError = error instanceof Error ? error.message : "标准错误保存失败。"; void stopTree(child);
      }); });
      const ended = await new Promise<{ code: number | null; error: string | null }>((resolve) => {
        child.once("error", (error) => resolve({ code: null, error: error.message }));
        child.once("close", (code) => resolve({ code, error: null }));
      });
      clearTimeout(timeout);
      await Promise.all([stdoutWrite, stderrWrite]);
      if (carry) inspectEvaluationEvent(execution.host, carry, prepared.skillName, execution);
      await stdout.close();
      await stderr.close();
      state.child = null;
      state.currentId = null;
      execution.finishedAt = new Date().toISOString();
      execution.durationMs = execution.startedAt ? Math.max(0, Date.parse(execution.finishedAt) - Date.parse(execution.startedAt)) : null;
      execution.exitCode = ended.code;
      execution.status = state.cancel || state.canceledIds.has(execution.id) ? "canceled" : timedOut ? "timed-out" : ended.code === 0 && !outputLimited && !logError ? "succeeded" : "failed";
      execution.error = execution.status === "canceled" ? "用户取消运行。" : timedOut ? "运行超时。" : outputLimited ? "输出超过 20 MiB。" : logError ?? ended.error;
      if (execution.loadEvidence === "unknown" && execution.status === "succeeded" && (!execution.skillEnabled || invocationMode === "auto")) {
        execution.loadEvidence = "not-observed";
      }
      const after = await fileMap(execution.workDirectory, prepared.skillName);
      execution.changedFiles = changedFiles(before, after);
      execution.checks = execution.status === "succeeded"
        ? await evaluateChecks(prepared.caseSnapshot.checks, prepared.fixtureDirectory, execution.workDirectory, execution.finalAnswer) : [];
      await this.store.saveRunGroup(group);
    }
    group.status = state.cancel ? "canceled" : "completed";
    group.completedAt = new Date().toISOString();
    await this.store.saveRunGroup(group);
    this.active.delete(group.id);
    return structuredClone(group);
  }
}
