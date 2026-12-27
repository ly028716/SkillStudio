import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  EvaluationCaseRevision,
  EvaluationFileDiff,
  EvaluationHost,
  EvaluationRunGroup,
  RuleDetail,
} from "@skillstudio/contracts";
import { CONTRACT_SCHEMA_VERSION } from "@skillstudio/contracts";
import { compareHostPair } from "../evaluation/comparison.js";
import { buildExecutionDiffs } from "../evaluation/diff.js";
import { discoverHostCommand, type HostCommand } from "../evaluation/hosts.js";
import { prepareEvaluation, resolveSelectedHosts, type PreparedEvaluation } from "../evaluation/preflight.js";
import { EvaluationRunner } from "../evaluation/runner.js";
import { hashFixtureDirectory, hashSkillDirectory } from "../evaluation/snapshot.js";
import { EvaluationStore } from "../evaluation/store.js";
import { loadSuiteConfig, renderDefaultConfigTemplate, type SuiteCaseDefinition } from "./config.js";
import { buildCliReport, renderHtmlReport, type CiFailOnPolicy, type CliCaseReport } from "./report.js";

export interface CliDependencies {
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  discoverHost?: (host: EvaluationHost) => Promise<HostCommand | null>;
  executeGroup?: (prepared: PreparedEvaluation, dataDirectory: string) => Promise<EvaluationRunGroup>;
}

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const VALID_FAIL_ON = new Set<CiFailOnPolicy>(["none", "regression", "invalid", "failure"]);

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") { positionals.push(...argv.slice(i + 1)); break; }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (["force", "json", "dry-run", "help"].includes(key) || !next || next.startsWith("--")) {
          flags.set(key, true);
        } else {
          flags.set(key, next);
          i += 1;
        }
      }
      continue;
    }
    if (arg === "-h") { flags.set("help", true); continue; }
    positionals.push(arg);
  }
  const command = positionals.shift() ?? "help";
  return { command, positionals, flags };
}

export function cliHelpText(): string {
  return `SkillStudio CLI — 声明式 Skill 评测与 CI 质量门禁

用法:
  skillstudio init [file] [--force]
      生成声明式 skill-eval.yaml 配置模板

  skillstudio validate [config] [--json]
      校验配置文件、SKILL.md frontmatter 与源目录快照边界

  skillstudio preflight [config] [--case <id>] [--host <codex|claude-code>] [--json]
      执行宿主 CLI、登录状态与同名 Skill 冲突预检

  skillstudio run [config] [选项]
      执行评测矩阵并输出 JSON / HTML 报告
      选项:
        --case <id>                仅运行指定案例 ID
        --host <codex|claude-code> 覆盖运行宿主
        --trials <1..10>           覆盖重复运行轮次
        --output <dir>             运行证据与报告输出目录
        --report <file>            指定 HTML 报告路径
        --fail-on <policy>         CI 门禁策略: none | regression | invalid | failure（默认 regression）
        --dry-run                  仅校验并输出执行矩阵，不启动宿主 CLI
        --json                     输出机器可读 JSON
`;
}

async function buildRuleDetail(skillDirectory: string, caseId: string): Promise<{ rule: RuleDetail; root: string }> {
  const manifestPath = path.join(skillDirectory, "SKILL.md");
  const content = await readFile(manifestPath, "utf8");
  const root = path.dirname(skillDirectory);
  const relativePath = `${path.basename(skillDirectory)}/SKILL.md`;
  return {
    root,
    rule: {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: `cli:${caseId}`,
      rootId: "cli-root",
      relativePath,
      fileName: "SKILL.md",
      format: "skill",
      title: path.basename(skillDirectory),
      summary: content.slice(0, 120),
      contentVersion: "cli",
      toolStatus: "known_path",
      content,
    },
  };
}

function applyOverrides(cases: SuiteCaseDefinition[], flags: Map<string, string | boolean>): SuiteCaseDefinition[] {
  const caseFilter = typeof flags.get("case") === "string" ? String(flags.get("case")) : undefined;
  const hostOverride = typeof flags.get("host") === "string" ? String(flags.get("host")) : undefined;
  const trialsRaw = typeof flags.get("trials") === "string" ? Number(flags.get("trials")) : undefined;

  if (hostOverride && hostOverride !== "codex" && hostOverride !== "claude-code") {
    throw new Error(`--host 参数无效：${hostOverride}（仅支持 codex 或 claude-code）`);
  }
  if (trialsRaw !== undefined && (!Number.isSafeInteger(trialsRaw) || trialsRaw < 1 || trialsRaw > 10)) {
    throw new Error("--trials 必须是 1 到 10 之间的整数。");
  }

  let selected = caseFilter ? cases.filter((item) => item.id === caseFilter) : cases;
  if (caseFilter && selected.length === 0) throw new Error(`未找到案例 ID：${caseFilter}`);

  return selected.map((item) => ({
    ...item,
    input: {
      ...item.input,
      ...(hostOverride ? { hosts: [hostOverride as EvaluationHost] } : {}),
      ...(trialsRaw !== undefined ? { trials: trialsRaw } : {}),
    },
  }));
}

function toCaseRevision(item: SuiteCaseDefinition): EvaluationCaseRevision {
  const now = new Date().toISOString();
  return {
    ...item.input,
    id: item.id,
    revision: 1,
    ownerSessionId: "cli",
    createdAt: now,
    updatedAt: now,
  };
}

async function defaultExecuteGroup(prepared: PreparedEvaluation, dataDirectory: string): Promise<EvaluationRunGroup> {
  const store = new EvaluationStore(dataDirectory);
  await store.load();
  const runner = new EvaluationRunner(store, dataDirectory);
  const started = await runner.start(prepared, "cli");
  const finished = await runner.waitForCompletion(started.id);
  return finished ?? started;
}

export async function runCli(argv: string[], deps: CliDependencies = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((text) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text) => process.stderr.write(text));
  const discoverHost = deps.discoverHost ?? discoverHostCommand;
  const executeGroup = deps.executeGroup ?? defaultExecuteGroup;

  const { command, positionals, flags } = parseCliArgs(argv);
  const asJson = flags.get("json") === true;

  if (flags.get("help") === true || command === "help") {
    stdout(cliHelpText());
    return 0;
  }

  try {
    if (command === "init") {
      const target = path.resolve(cwd, positionals[0] ?? "skill-eval.yaml");
      const force = flags.get("force") === true;
      if (!force) {
        let exists = false;
        try { await access(target); exists = true; } catch { exists = false; }
        if (exists) {
          stderr(`文件已存在：${target}（如需覆盖请添加 --force）\n`);
          return 1;
        }
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, renderDefaultConfigTemplate(), "utf8");
      stdout(`已生成配置文件：${target}\n`);
      return 0;
    }

    if (command === "validate") {
      const suite = await loadSuiteConfig(positionals[0], cwd);
      const summary = [];
      for (const item of suite.cases) {
        const [skillHash, fixtureHash] = await Promise.all([
          hashSkillDirectory(item.skillPath),
          hashFixtureDirectory(item.input.projectPath),
        ]);
        const manifest = await readFile(path.join(item.skillPath, "SKILL.md"), "utf8");
        if (!/^---\r?\n[\s\S]*?^name:\s*["']?[a-z0-9][a-z0-9-]{0,63}["']?\s*$/m.test(manifest)) {
          throw new Error(`案例 "${item.id}" 的 SKILL.md 缺少有效 name 字段。`);
        }
        summary.push({
          id: item.id,
          name: item.input.name,
          hosts: item.input.hosts ?? ["codex", "claude-code"],
          invocationMode: item.input.invocationMode ?? "explicit",
          trials: item.input.trials ?? 1,
          skillDigest: skillHash.digest,
          fixtureDigest: fixtureHash.digest,
        });
      }
      if (asJson) stdout(`${JSON.stringify({ valid: true, configPath: suite.configPath, cases: summary }, null, 2)}\n`);
      else stdout(`配置校验通过：${suite.configPath}（共 ${summary.length} 个案例）\n`);
      return 0;
    }

    if (command === "preflight" || command === "run") {
      const suite = await loadSuiteConfig(positionals[0], cwd);
      const selected = applyOverrides(suite.cases, flags);
      const failOnRaw = typeof flags.get("fail-on") === "string" ? String(flags.get("fail-on")) : "regression";
      if (!VALID_FAIL_ON.has(failOnRaw as CiFailOnPolicy)) {
        throw new Error(`--fail-on 参数无效：${failOnRaw}`);
      }
      const failOn = failOnRaw as CiFailOnPolicy;
      const dryRun = flags.get("dry-run") === true;
      const outputDirArg = typeof flags.get("output") === "string" ? String(flags.get("output")) : undefined;
      const reportPathArg = typeof flags.get("report") === "string" ? String(flags.get("report")) : undefined;

      const usingTempDir = !outputDirArg;
      const dataDirectory = outputDirArg ? path.resolve(cwd, outputDirArg) : await mkdtemp(path.join(tmpdir(), "skillstudio-cli-"));
      try {
        const preparedList: Array<{ def: SuiteCaseDefinition; prepared: PreparedEvaluation }> = [];
        for (const item of selected) {
          const { rule, root } = await buildRuleDetail(item.skillPath, item.id);
          const prepared = await prepareEvaluation(toCaseRevision(item), rule, root, dataDirectory, { discoverHost });
          preparedList.push({ def: item, prepared });
        }

        const allReady = preparedList.every(({ prepared }) => prepared.public.ready);
        if (command === "preflight" || dryRun) {
          const payload = {
            configPath: suite.configPath,
            ready: allReady,
            dryRun: command === "run" && dryRun,
            cases: preparedList.map(({ def, prepared }) => {
              const hosts = resolveSelectedHosts(def.input);
              const trials = def.input.trials ?? 1;
              return {
                id: def.id,
                name: def.input.name,
                hosts,
                invocationMode: def.input.invocationMode ?? "explicit",
                expectTrigger: def.input.expectTrigger ?? true,
                trials,
                plannedExecutions: hosts.length * 2 * trials,
                ready: prepared.public.ready,
                preflight: prepared.public,
              };
            }),
          };
          if (asJson) stdout(`${JSON.stringify(payload, null, 2)}\n`);
          else {
            stdout(`预检结果：${allReady ? "全部就绪" : "存在受阻项"}（共 ${payload.cases.length} 个案例）\n`);
            for (const item of payload.cases) {
              stdout(`- ${item.id}: ${item.ready ? "就绪" : "受阻"} · ${item.hosts.join("+")} · ${item.invocationMode} · ${item.plannedExecutions} 次执行\n`);
            }
          }
          return allReady ? 0 : 1;
        }

        if (!allReady) {
          const blocked = preparedList.filter(({ prepared }) => !prepared.public.ready).map(({ def }) => def.id);
          if (asJson) {
            stdout(`${JSON.stringify({ configPath: suite.configPath, ready: false, blockedCases: blocked, preflights: preparedList.map(({ prepared }) => prepared.public) }, null, 2)}\n`);
          } else {
            stderr(`预检受阻，未启动运行：${blocked.join(", ")}\n`);
          }
          return 1;
        }

        const caseReports: CliCaseReport[] = [];
        for (const { def, prepared } of preparedList) {
          const group = await executeGroup(prepared, dataDirectory);
          const hosts = resolveSelectedHosts(group.caseSnapshot);
          const comparisons = hosts.map((host) => compareHostPair(group, host));
          const diffs: Record<string, EvaluationFileDiff[]> = {};
          for (const exec of group.executions) {
            if (exec.changedFiles.length > 0) {
              diffs[exec.id] = await buildExecutionDiffs(group.fixtureSnapshotPath, exec.workDirectory, exec.changedFiles);
            }
          }
          caseReports.push({
            caseId: def.id,
            caseName: def.input.name,
            invocationMode: def.input.invocationMode ?? "explicit",
            expectTrigger: def.input.expectTrigger ?? true,
            trials: def.input.trials ?? 1,
            skillDigest: group.skillDigest,
            fixtureDigest: group.fixtureDigest,
            status: group.status,
            comparisons,
            executions: group.executions,
            diffs,
          });
        }

        const report = buildCliReport(suite.configPath, failOn, caseReports);
        if (outputDirArg) {
          await mkdir(dataDirectory, { recursive: true });
          await writeFile(path.join(dataDirectory, "report.json"), JSON.stringify(report, null, 2), "utf8");
          const htmlPath = reportPathArg ? path.resolve(cwd, reportPathArg) : path.join(dataDirectory, "report.html");
          await mkdir(path.dirname(htmlPath), { recursive: true });
          await writeFile(htmlPath, renderHtmlReport(report), "utf8");
        } else if (reportPathArg) {
          const htmlPath = path.resolve(cwd, reportPathArg);
          await mkdir(path.dirname(htmlPath), { recursive: true });
          await writeFile(htmlPath, renderHtmlReport(report), "utf8");
        }

        if (asJson) stdout(`${JSON.stringify(report, null, 2)}\n`);
        else {
          stdout(`评测完成：${report.gatePassed ? "门禁通过" : "门禁未通过"}（策略：${report.failOn}，案例数：${report.cases.length}）\n`);
          for (const reason of report.gateReasons) stderr(`- ${reason}\n`);
        }
        return report.gatePassed ? 0 : 1;
      } finally {
        if (usingTempDir) await rm(dataDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    stderr(`未知子命令：${command}\n\n${cliHelpText()}`);
    return 2;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (asJson) stdout(`${JSON.stringify({ error: message }, null, 2)}\n`);
    else stderr(`错误：${message}\n`);
    return 1;
  }
}

export function createTemporaryRunId(): string {
  return randomUUID();
}
