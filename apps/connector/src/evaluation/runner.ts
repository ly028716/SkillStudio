import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, open, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { EvaluationExecution, EvaluationHost, EvaluationRunGroup } from "@skillstudio/contracts";
import { evaluateChecks } from "./checks.js";
import type { PreparedEvaluation } from "./preflight.js";
import type { EvaluationStore } from "./store.js";

const pairs: Array<{ host: EvaluationHost; enabled: boolean }> = [
  { host: "codex", enabled: false }, { host: "codex", enabled: true },
  { host: "claude-code", enabled: false }, { host: "claude-code", enabled: true },
];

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

function inspectEvent(host: EvaluationHost, line: string, skillName: string, execution: EvaluationExecution): void {
  let event: unknown;
  try { event = JSON.parse(line); } catch { return; }
  if (!event || typeof event !== "object") return;
  const value = event as Record<string, unknown>;
  if (host === "claude-code") {
    if (value.type === "result" && typeof value.result === "string") execution.finalAnswer = value.result;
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
    if ((value.type === "item.started" || value.type === "item.completed") && item?.type === "command_execution" && typeof item.command === "string") {
      const command = item.command.replaceAll("\\", "/");
      const work = execution.workDirectory.replaceAll("\\", "/");
      if (command.includes(`.agents/skills/${skillName}/SKILL.md`) && /\b(cat|type|Get-Content|readFile|open)\b/i.test(command)
        && (!/[A-Za-z]:\/[^\s"']*\.agents\/skills\//.test(command) || command.includes(work))) execution.loadEvidence = "observed";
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
  } else child.kill();
}

export class EvaluationRunner {
  private readonly active = new Map<string, { child: ChildProcessWithoutNullStreams | null; currentId: string | null; cancel: boolean; canceledIds: Set<string> }>();

  constructor(private readonly store: EvaluationStore, private readonly dataDirectory: string) {}

  async start(prepared: PreparedEvaluation, ownerSessionId: string): Promise<EvaluationRunGroup> {
    if (!prepared.public.ready || !prepared.commands.codex || !prepared.commands["claude-code"]) throw new Error("PREFLIGHT_BLOCKED");
    const id = randomUUID();
    const now = new Date().toISOString();
    const groupDirectory = path.join(this.dataDirectory, "evaluation", "runs", id);
    const executions: EvaluationExecution[] = pairs.map(({ host, enabled }) => {
      const executionId = randomUUID();
      const condition = enabled ? "skill" : "baseline";
      const directory = path.join(groupDirectory, `${host}-${condition}-${executionId}`);
      const modelId = host === "codex" ? prepared.caseSnapshot.codexModel : prepared.caseSnapshot.claudeModel;
      return { id: executionId, host, skillEnabled: enabled, status: "queued", startedAt: null, finishedAt: null,
        hostVersion: prepared.commands[host]!.version, modelId,
        configuration: host === "codex" ? `模型 ${modelId}；隔离用户配置和规则；${prepared.caseSnapshot.writePolicy}`
          : `模型 ${modelId}；项目设置源；受限模式；文件工具；${prepared.caseSnapshot.writePolicy}`,
        workDirectory: directory, stdoutPath: `${directory}.stdout.jsonl`,
        stderrPath: `${directory}.stderr.txt`, finalAnswer: "", exitCode: null, loadEvidence: "unknown", changedFiles: [], checks: [], error: null };
    });
    const group: EvaluationRunGroup = { id, ownerSessionId, caseId: prepared.caseSnapshot.id, caseRevision: prepared.caseSnapshot.revision,
      caseSnapshot: structuredClone(prepared.caseSnapshot), skillDigest: prepared.public.skillDigest,
      fixtureDigest: prepared.public.fixtureDigest, skillSnapshotPath: prepared.skillDirectory,
      fixtureSnapshotPath: prepared.fixtureDirectory, createdAt: now, completedAt: null, status: "queued", executions, reviews: [] };
    await this.store.saveRunGroup(group);
    this.active.set(id, { child: null, currentId: null, cancel: false, canceledIds: new Set() });
    void this.execute(group, prepared).catch(async (error: unknown) => {
      group.status = "interrupted";
      group.completedAt = new Date().toISOString();
      for (const execution of group.executions) if (execution.status === "queued" || execution.status === "running") {
        execution.status = "interrupted";
        execution.error = error instanceof Error ? error.message : "执行服务发生未知错误。";
        execution.finishedAt = group.completedAt;
      }
      await this.store.saveRunGroup(group).catch(() => undefined);
      this.active.delete(id);
    });
    return group;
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

  private async execute(group: EvaluationRunGroup, prepared: PreparedEvaluation): Promise<void> {
    const state = this.active.get(group.id)!;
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
      const prompt = execution.skillEnabled
        ? `${execution.host === "codex" ? "$" : "/"}${prepared.skillName}\n${task}` : task;
      const args = execution.host === "codex"
        ? [...command.prefix, "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
          "-m", execution.modelId, "-s", prepared.caseSnapshot.writePolicy === "read-only" ? "read-only" : "workspace-write", "-C", execution.workDirectory, "-"]
        : [...command.prefix, "-p", prompt, "--model", execution.modelId, "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "project", "--restricted",
          "--permission-mode", prepared.caseSnapshot.writePolicy === "read-only" ? "dontAsk" : "acceptEdits", "--permission-prompts", "none",
          "--tools", prepared.caseSnapshot.writePolicy === "read-only" ? "Read,Glob,Grep" : "Read,Edit,Write,Glob,Grep"];
      const stdout = await open(execution.stdoutPath, "wx", 0o600);
      const stderr = await open(execution.stderrPath, "wx", 0o600);
      const child = spawn(command.executable, args, { cwd: execution.workDirectory, shell: false, windowsHide: true,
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
        for (const line of lines) inspectEvent(execution.host, line, prepared.skillName, execution);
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
      if (carry) inspectEvent(execution.host, carry, prepared.skillName, execution);
      await stdout.close();
      await stderr.close();
      state.child = null;
      state.currentId = null;
      execution.finishedAt = new Date().toISOString();
      execution.exitCode = ended.code;
      execution.status = state.cancel || state.canceledIds.has(execution.id) ? "canceled" : timedOut ? "timed-out" : ended.code === 0 && !outputLimited && !logError ? "succeeded" : "failed";
      execution.error = execution.status === "canceled" ? "用户取消运行。" : timedOut ? "运行超时。" : outputLimited ? "输出超过 20 MiB。" : logError ?? ended.error;
      if (!execution.skillEnabled && execution.loadEvidence === "unknown" && execution.status === "succeeded") execution.loadEvidence = "not-observed";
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
  }
}
