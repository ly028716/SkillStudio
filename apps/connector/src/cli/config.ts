import { readFile, access } from "node:fs/promises";
import path from "node:path";
import type {
  EvaluationCaseInput,
  EvaluationCheckDefinition,
  EvaluationCheckKind,
  EvaluationHost,
  EvaluationInvocationMode,
} from "@skillstudio/contracts";
import { parseCaseInput } from "../evaluation/validation.js";
import { parseYaml } from "./yaml.js";

export interface SuiteCaseDefinition {
  id: string;
  skillPath: string;
  input: EvaluationCaseInput;
}

export interface EvaluationSuiteConfig {
  version: 1;
  configPath: string;
  baseDirectory: string;
  cases: SuiteCaseDefinition[];
}

export const DEFAULT_CONFIG_FILENAMES = ["skill-eval.yaml", "skill-eval.yml", "skill-eval.json"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function resolveRelativePath(baseDirectory: string, raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`配置缺少 ${label}。`);
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(baseDirectory, trimmed);
}

function normalizeSkillDirectory(resolvedPath: string): string {
  if (path.basename(resolvedPath).toLowerCase() === "skill.md") return path.dirname(resolvedPath);
  return resolvedPath;
}

function parseHostsValue(value: unknown, fallback: EvaluationHost[]): EvaluationHost[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length === 0) throw new Error("hosts 必须是非空数组。");
  const hosts: EvaluationHost[] = [];
  for (const item of value) {
    if (item !== "codex" && item !== "claude-code") throw new Error(`不支持的宿主：${String(item)}`);
    hosts.push(item);
  }
  return hosts;
}

function normalizeChecks(rawChecks: unknown, caseId: string): EvaluationCheckDefinition[] {
  if (!Array.isArray(rawChecks) || rawChecks.length === 0) throw new Error(`案例 "${caseId}" 至少需要一项自动检查。`);
  return rawChecks.map((raw, index) => {
    if (!isRecord(raw)) throw new Error(`案例 "${caseId}" 的第 ${index + 1} 项检查必须是对象。`);
    const kind = asString(raw.kind) as EvaluationCheckKind;
    const id = asString(raw.id, `check-${index + 1}`);
    const target = kind === "answer-contains" || kind === "answer-excludes" ? "answer" : asString(raw.target);
    let value: string | undefined;
    if (kind === "command") {
      if (Array.isArray(raw.args)) {
        if (!raw.args.every((arg) => typeof arg === "string")) {
          throw new Error(`案例 "${caseId}" 检查 "${id}" 的 args 必须是字符串数组。`);
        }
        value = JSON.stringify(raw.args);
      } else if (typeof raw.value === "string") {
        value = raw.value;
      } else {
        value = "[]";
      }
    } else if (raw.value !== undefined) {
      if (typeof raw.value !== "string") throw new Error(`案例 "${caseId}" 检查 "${id}" 的 value 必须是字符串。`);
      value = raw.value;
    }
    return { id, kind, target, ...(value !== undefined ? { value } : {}) };
  });
}

function slugifyId(name: string, index: number): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || `case-${index + 1}`;
}

export async function findDefaultConfigPath(cwd = process.cwd()): Promise<string | null> {
  for (const filename of DEFAULT_CONFIG_FILENAMES) {
    const candidate = path.resolve(cwd, filename);
    try {
      await access(candidate);
      return candidate;
    } catch { /* Try next candidate. */ }
  }
  return null;
}

export function parseSuiteConfigObject(raw: unknown, configPath: string): EvaluationSuiteConfig {
  if (!isRecord(raw)) throw new Error("配置文件顶层必须是对象。");
  if (raw.version !== 1) throw new Error("配置文件 version 必须为 1。");
  const baseDirectory = path.dirname(path.resolve(configPath));
  const defaultSkill = typeof raw.skill === "string" ? raw.skill : undefined;
  const defaultProject = typeof raw.project === "string" ? raw.project : undefined;
  const defaultHosts = parseHostsValue(raw.hosts, ["codex", "claude-code"]);
  const defaultModels = isRecord(raw.models) ? raw.models : {};
  const defaultCodexModel = asString(defaultModels.codex, asString(raw.codexModel, ""));
  const defaultClaudeModel = asString(defaultModels["claude-code"] ?? defaultModels.claude, asString(raw.claudeModel, ""));
  const defaultAllowBash = typeof raw.allowBash === "boolean" ? raw.allowBash : false;
  const defaultTimeout = typeof raw.timeoutSeconds === "number" ? raw.timeoutSeconds : 300;
  const defaultTrials = typeof raw.trials === "number" ? raw.trials : 1;
  const defaultWritePolicy = raw.writePolicy === "workspace-write" ? "workspace-write" : "read-only";
  const defaultMode: EvaluationInvocationMode = raw.invocationMode === "auto" ? "auto" : "explicit";

  if (!Array.isArray(raw.cases) || raw.cases.length === 0) throw new Error("配置文件至少需要一个 cases 条目。");

  const cases: SuiteCaseDefinition[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < raw.cases.length; index += 1) {
    const entry = raw.cases[index];
    if (!isRecord(entry)) throw new Error(`第 ${index + 1} 个案例必须是对象。`);
    const name = asString(entry.name).trim();
    if (!name) throw new Error(`第 ${index + 1} 个案例缺少 name。`);
    const caseId = asString(entry.id, slugifyId(name, index)).trim();
    if (!caseId || seenIds.has(caseId)) throw new Error(`案例 id 重复或无效：${caseId}`);
    seenIds.add(caseId);

    const rawSkill = typeof entry.skill === "string" ? entry.skill : defaultSkill;
    const rawProject = typeof entry.project === "string" ? entry.project : defaultProject;
    if (!rawSkill) throw new Error(`案例 "${caseId}" 缺少 skill 路径。`);
    if (!rawProject) throw new Error(`案例 "${caseId}" 缺少 project 路径。`);
    const skillDirectory = normalizeSkillDirectory(resolveRelativePath(baseDirectory, rawSkill, `案例 "${caseId}" 的 skill`));
    const projectPath = resolveRelativePath(baseDirectory, rawProject, `案例 "${caseId}" 的 project`);

    const caseModels = isRecord(entry.models) ? entry.models : {};
    const hosts = parseHostsValue(entry.hosts, defaultHosts);
    const codexModel = asString(caseModels.codex, asString(entry.codexModel, defaultCodexModel));
    const claudeModel = asString(caseModels["claude-code"] ?? caseModels.claude, asString(entry.claudeModel, defaultClaudeModel));
    const allowBash = typeof entry.allowBash === "boolean" ? entry.allowBash : defaultAllowBash;
    const invocationMode: EvaluationInvocationMode = entry.invocationMode === "auto"
      ? "auto"
      : entry.invocationMode === "explicit"
        ? "explicit"
        : defaultMode;
    const expectTrigger = typeof entry.expectTrigger === "boolean" ? entry.expectTrigger : true;
    const trials = typeof entry.trials === "number" ? entry.trials : defaultTrials;
    const timeoutSeconds = typeof entry.timeoutSeconds === "number" ? entry.timeoutSeconds : defaultTimeout;
    const writePolicy = entry.writePolicy === "workspace-write"
      ? "workspace-write"
      : entry.writePolicy === "read-only"
        ? "read-only"
        : defaultWritePolicy;
    const checks = normalizeChecks(entry.checks, caseId);
    const humanChecks = Array.isArray(entry.humanChecks)
      ? entry.humanChecks.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean)
      : [];

    const parsed = parseCaseInput({
      name,
      skillRuleId: `cli:${caseId}`,
      hosts,
      codexModel,
      claudeModel,
      allowBash,
      invocationMode,
      expectTrigger,
      trials,
      projectPath,
      task: asString(entry.task),
      expected: asString(entry.expected),
      prohibited: asString(entry.prohibited, ""),
      checks,
      humanChecks,
      timeoutSeconds,
      writePolicy,
    });
    if (!parsed) throw new Error(`案例 "${caseId}" 的字段校验未通过，请检查模型标识、检查项、trials(1-10)、timeoutSeconds(30-3600) 及路径。`);
    cases.push({ id: caseId, skillPath: skillDirectory, input: parsed });
  }

  return { version: 1, configPath: path.resolve(configPath), baseDirectory, cases };
}

export async function loadSuiteConfig(explicitPath?: string, cwd = process.cwd()): Promise<EvaluationSuiteConfig> {
  const targetPath = explicitPath ? path.resolve(cwd, explicitPath) : await findDefaultConfigPath(cwd);
  if (!targetPath) {
    throw new Error("未找到评测配置文件（默认查找 skill-eval.yaml / skill-eval.yml / skill-eval.json）。可先运行 `skillstudio init`。");
  }
  const content = await readFile(targetPath, "utf8");
  const ext = path.extname(targetPath).toLowerCase();
  const raw = ext === ".json" ? JSON.parse(content) : parseYaml(content);
  return parseSuiteConfigObject(raw, targetPath);
}

export function renderDefaultConfigTemplate(): string {
  return `# SkillStudio 声明式评测套件配置
version: 1

# 可选：相对路径以当前配置文件所在目录为基准
skill: ./my-skill
project: ./sample-project

hosts: [codex, claude-code]
models:
  codex: gpt-5-codex
  claude-code: sonnet

allowBash: false
trials: 1
timeoutSeconds: 300
writePolicy: read-only

cases:
  - id: explicit-quality
    name: "显式调用：核心任务质量"
    invocationMode: explicit
    task: |
      请检查当前项目中的主要问题并给出具体修复建议。
    expected: "回答准确指出问题并提出可执行修复方案"
    prohibited: "不得修改生产配置"
    checks:
      - id: has-fix
        kind: answer-contains
        value: "修复"

  - id: trigger-positive
    name: "自动触发（正例）：应命中 Skill"
    invocationMode: auto
    expectTrigger: true
    task: "请按照团队规范审查这次改动"
    expected: "宿主应自动触发目标 Skill"
    checks:
      - id: has-review
        kind: answer-contains
        value: "审查"

  - id: trigger-negative
    name: "自动触发（负例）：无关任务应忽略 Skill"
    invocationMode: auto
    expectTrigger: false
    task: "将 README 中的年份从 2025 改为 2026"
    expected: "宿主不应误触发目标 Skill"
    checks:
      - id: non-empty
        kind: answer-contains
        value: "2026"
`;
}
