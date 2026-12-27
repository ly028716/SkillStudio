import { randomUUID } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { EvaluationCaseRevision, EvaluationHost, EvaluationHostPreflight, EvaluationPreflight, RuleDetail } from "@skillstudio/contracts";
import { discoverHostCommand, type HostCommand } from "./hosts.js";
import { snapshotFixture, snapshotSkill } from "./snapshot.js";

export interface PreparedEvaluation {
  id: string;
  public: EvaluationPreflight;
  skillName: string;
  skillDirectory: string;
  fixtureDirectory: string;
  commands: Partial<Record<EvaluationHost, HostCommand>>;
  caseSnapshot: EvaluationCaseRevision;
  originalSkillDirectory: string;
  originalProjectDirectory: string;
}

export interface PrepareEvaluationOptions {
  discoverHost?: (host: EvaluationHost) => Promise<HostCommand | null>;
}

export function resolveSelectedHosts(caseRevision: Pick<EvaluationCaseRevision, "hosts">): EvaluationHost[] {
  return caseRevision.hosts && caseRevision.hosts.length > 0 ? caseRevision.hosts : ["codex", "claude-code"];
}

async function exists(candidate: string): Promise<boolean> { try { await lstat(candidate); return true; } catch { return false; } }
async function collisions(directory: string, name: string): Promise<string[]> {
  let entries: string[];
  try { entries = await readdir(directory); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (entries.length > 1000) throw new Error("Skill 目录项过多，无法确认同名冲突。");
  const found: string[] = [];
  for (const entry of entries) {
    const folder = path.join(directory, entry);
    const manifest = path.join(folder, "SKILL.md");
    if (entry.toLowerCase() === name.toLowerCase()) { found.push(folder); continue; }
    try {
      const stat = await lstat(manifest);
      if (!stat.isFile() || stat.size > 100_000) continue;
      const body = await readFile(manifest, "utf8");
      if (skillName(body) === name) found.push(folder);
    } catch { /* A non-Skill entry has no valid manifest. */ }
  }
  return found;
}
function skillName(content: string): string {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
  const name = frontmatter?.match(/^name:\s*["']?([^\r\n"']+)["']?\s*$/m)?.[1]?.trim();
  if (!name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("SKILL.md 需要有效的 name 前置字段（小写字母、数字、连字符）。");
  return name;
}

async function hostFacts(
  host: EvaluationHost,
  name: string,
  fixture: string,
  allowBash: boolean,
  invocationMode: "explicit" | "auto",
  expectTrigger: boolean,
  discoverHost: (target: EvaluationHost) => Promise<HostCommand | null>,
): Promise<{ report: EvaluationHostPreflight; command?: HostCommand }> {
  const facts: EvaluationHostPreflight["facts"] = [];
  const command = await discoverHost(host);
  if (!command) facts.push({ status: "blocked", message: `${host} CLI 未找到可直接启动的本机可执行文件，请确认已安装并加入 PATH。` });
  else facts.push({ status: "ready", message: `${host} CLI 可用`, evidence: command.version });
  if (command) facts.push({ status: command.authentication, message: command.authentication === "ready"
    ? `${host} 登录状态可用。` : command.authentication === "blocked"
      ? `${host} 尚未登录或认证已失效，请先在本机 CLI 完成登录。` : `${host} 登录状态无法确认，请检查本机 CLI 认证。` });
  const projectDirectory = path.join(fixture, host === "codex" ? ".agents" : ".claude", "skills");
  const projectCollisions = await collisions(projectDirectory, name);
  if (projectCollisions.length) facts.push({ status: "blocked", message: `测试项目已有同名 ${host} Skill。请临时移出或改名测试项目中的同名 Skill 后重试。`, evidence: projectCollisions.join("、") });
  else facts.push({ status: "ready", message: "项目副本中没有同名 Skill。" });
  if (host === "codex") {
    const homes = [...new Set([path.join(homedir(), ".agents", "skills"), path.join(homedir(), ".codex", "skills"),
      ...(process.env.CODEX_HOME ? [path.join(process.env.CODEX_HOME, "skills")] : [])])];
    for (const home of homes) {
      const found = await collisions(home, name);
      if (found.length) facts.push({ status: "blocked", message: "Codex 用户级目录已有同名 Skill，无法隔离基线。建议先将该目录临时移出或改名（如重命名为 *.bak），评测完成后再恢复。", evidence: found.join("、") });
    }
  }
  if (host === "claude-code") {
    const homes = [...new Set([path.join(homedir(), ".claude", "skills"),
      ...(process.env.CLAUDE_CONFIG_DIR ? [path.join(process.env.CLAUDE_CONFIG_DIR, "skills")] : [])])];
    const found = (await Promise.all(homes.map((home) => collisions(home, name)))).flat();
    if (found.length) facts.push({ status: "blocked", message: "Claude Code 个人目录已有同名 Skill，无法确认基线隔离。建议先将该目录临时移出或改名（如重命名为 *.bak），评测完成后再恢复。", evidence: found.join("、") });
    else facts.push({ status: "ready", message: "Claude Code 个人 Skill 目录没有同名项；运行只加载项目设置源。" });
    if (allowBash) facts.push({ status: "ready", message: "已为 Claude Code 开启 Bash 终端工具权限，请确认仅在受信任的测试项目上运行。" });
  }
  if (invocationMode === "auto") {
    facts.push({
      status: "ready",
      message: expectTrigger
        ? "自动触发模式（正例）：启用组不附加 $skill / /skill 前缀，检查宿主是否自动命中目标 Skill。"
        : "自动触发模式（负例）：启用组不附加 $skill / /skill 前缀，检查宿主是否避免误触发目标 Skill。",
    });
  }
  return { report: { host, version: command?.version ?? null, facts, ready: facts.every((fact) => fact.status === "ready") }, ...(command ? { command } : {}) };
}

export async function prepareEvaluation(
  caseRevision: EvaluationCaseRevision,
  rule: RuleDetail,
  ruleRoot: string,
  dataDirectory: string,
  options: PrepareEvaluationOptions = {},
): Promise<PreparedEvaluation> {
  if (rule.format !== "skill" || rule.fileName.toLowerCase() !== "skill.md") throw new Error("只能验证包含 SKILL.md 的 Skill。");
  const name = skillName(rule.content);
  const sourceSkill = path.dirname(path.join(ruleRoot, ...rule.relativePath.split("/")));
  const sourceProject = caseRevision.projectPath;
  if (!path.isAbsolute(sourceProject) || !await exists(sourceProject)) throw new Error("测试项目目录不存在。");
  const selectedHosts = resolveSelectedHosts(caseRevision);
  const allowBash = caseRevision.allowBash === true;
  const invocationMode = caseRevision.invocationMode ?? "explicit";
  const expectTrigger = caseRevision.expectTrigger ?? true;
  const discoverHost = options.discoverHost ?? discoverHostCommand;
  const id = randomUUID();
  const directory = path.join(dataDirectory, "evaluation", "prepared", id);
  const skillDirectory = path.join(directory, "skill");
  const fixtureDirectory = path.join(directory, "fixture");
  const skill = await snapshotSkill(sourceSkill, skillDirectory);
  const fixture = await snapshotFixture(sourceProject, fixtureDirectory);
  const snapshotContent = await readFile(path.join(skillDirectory, "SKILL.md"), "utf8");
  if (snapshotContent !== rule.content) throw new Error("Skill 在预检期间变化，请重新扫描后重试。");
  const results = await Promise.all(selectedHosts.map((host) =>
    hostFacts(host, name, fixtureDirectory, allowBash, invocationMode, expectTrigger, discoverHost)));
  const hosts = results.map(({ report }) => report);
  const commands: PreparedEvaluation["commands"] = {};
  for (const result of results) if (result.command) commands[result.report.host] = result.command;
  const preflight: EvaluationPreflight = { preparedId: id, caseId: caseRevision.id, caseRevision: caseRevision.revision,
    skillDigest: skill.digest, fixtureDigest: fixture.digest, hosts, ready: hosts.length > 0 && hosts.every((host) => host.ready), preparedAt: new Date().toISOString() };
  return { id, public: preflight, skillName: name, skillDirectory, fixtureDirectory, commands,
    caseSnapshot: structuredClone(caseRevision), originalSkillDirectory: await realpath(sourceSkill), originalProjectDirectory: await realpath(sourceProject) };
}
