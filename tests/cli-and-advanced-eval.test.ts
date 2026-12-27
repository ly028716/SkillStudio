import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { EvaluationExecution, EvaluationRunGroup } from "@skillstudio/contracts";
import { loadSuiteConfig, renderDefaultConfigTemplate } from "../apps/connector/src/cli/config.js";
import { buildCliReport, evaluateCiGate, renderHtmlReport, type CliCaseReport } from "../apps/connector/src/cli/report.js";
import { runCli } from "../apps/connector/src/cli/runner.js";
import { parseYaml } from "../apps/connector/src/cli/yaml.js";
import { compareHostPair } from "../apps/connector/src/evaluation/comparison.js";
import { parseCaseInput } from "../apps/connector/src/evaluation/validation.js";

test("parseYaml parses nested maps, object arrays, inline arrays, block scalars, quotes, and comments", () => {
  const doc = parseYaml(`
# Top comment
version: 1
enabled: true
nothing: null
hosts: [codex, "claude-code"]
note: "keep # hash inside quotes"
ratio: 0.75
cases:
  - id: case-a
    name: "First case"
    task: |
      line 1
      line 2

      line 4
    summary: >
      folded line
      continues here
    checks:
      - id: c1
        kind: command
        target: npm
        args: ["test", "--runInBand"]
`);
  assert.deepEqual(doc, {
    version: 1,
    enabled: true,
    nothing: null,
    hosts: ["codex", "claude-code"],
    note: "keep # hash inside quotes",
    ratio: 0.75,
    cases: [{
      id: "case-a",
      name: "First case",
      task: "line 1\nline 2\n\nline 4",
      summary: "folded line continues here",
      checks: [{
        id: "c1",
        kind: "command",
        target: "npm",
        args: ["test", "--runInBand"],
      }],
    }],
  });

  assert.throws(() => parseYaml("bad:\n\tindented: true"), /Tab/);
  assert.throws(() => parseYaml("items: [a, b"), /未正确闭合/);
  assert.throws(() => parseYaml("name: 'unterminated"), /未闭合/);
});

test("parseCaseInput validates invocationMode, expectTrigger, and trials", () => {
  const base = {
    name: "Trigger test",
    skillRuleId: "r1",
    hosts: ["claude-code"],
    codexModel: "",
    claudeModel: "sonnet",
    projectPath: path.resolve("."),
    task: "Review changes",
    expected: "Triggers skill",
    prohibited: "",
    checks: [{ id: "c1", kind: "answer-contains", target: "answer", value: "ok" }],
    humanChecks: [],
    timeoutSeconds: 60,
    writePolicy: "read-only" as const,
  };
  const defaults = parseCaseInput(base);
  assert.equal(defaults?.invocationMode, "explicit");
  assert.equal(defaults?.expectTrigger, true);
  assert.equal(defaults?.trials, 1);

  const autoNeg = parseCaseInput({ ...base, invocationMode: "auto", expectTrigger: false, trials: 3 });
  assert.equal(autoNeg?.invocationMode, "auto");
  assert.equal(autoNeg?.expectTrigger, false);
  assert.equal(autoNeg?.trials, 3);

  assert.equal(parseCaseInput({ ...base, invocationMode: "invalid" }), null);
  assert.equal(parseCaseInput({ ...base, expectTrigger: "false" }), null);
  assert.equal(parseCaseInput({ ...base, trials: 0 }), null);
  assert.equal(parseCaseInput({ ...base, trials: 11 }), null);
  assert.equal(parseCaseInput({ ...base, trials: 1.5 }), null);
});

function makeExecution(overrides: Partial<EvaluationExecution>): EvaluationExecution {
  return {
    id: randomUUID(),
    host: "claude-code",
    skillEnabled: false,
    trialIndex: 1,
    status: "succeeded",
    startedAt: "2026-12-27T00:00:00.000Z",
    finishedAt: "2026-12-27T00:00:02.000Z",
    hostVersion: "claude 2.0",
    modelId: "sonnet",
    configuration: "cfg",
    workDirectory: "/tmp/w",
    stdoutPath: "/tmp/out",
    stderrPath: "/tmp/err",
    finalAnswer: "ok",
    exitCode: 0,
    loadEvidence: "not-observed",
    changedFiles: [],
    checks: [{ checkId: "c1", status: "passed", evidence: "ok" }],
    error: null,
    durationMs: 2000,
    usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, totalTokens: 150, costUsd: 0.01 },
    ...overrides,
  };
}

function makeGroup(overrides: {
  invocationMode: "explicit" | "auto";
  expectTrigger: boolean;
  trials: number;
  executions: EvaluationExecution[];
}): EvaluationRunGroup {
  return {
    id: "g1",
    ownerSessionId: "s1",
    caseId: "case-1",
    caseRevision: 1,
    caseSnapshot: {
      id: "case-1",
      revision: 1,
      ownerSessionId: "s1",
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
      name: "demo",
      skillRuleId: "r1",
      hosts: ["claude-code"],
      codexModel: "",
      claudeModel: "sonnet",
      invocationMode: overrides.invocationMode,
      expectTrigger: overrides.expectTrigger,
      trials: overrides.trials,
      projectPath: "/tmp/p",
      task: "t",
      expected: "e",
      prohibited: "",
      checks: [{ id: "c1", kind: "answer-contains", target: "answer", value: "ok" }],
      humanChecks: [],
      timeoutSeconds: 60,
      writePolicy: "read-only",
    },
    skillDigest: "a".repeat(64),
    fixtureDigest: "b".repeat(64),
    skillSnapshotPath: "/tmp/s",
    fixtureSnapshotPath: "/tmp/f",
    createdAt: "2026-12-27T00:00:00.000Z",
    completedAt: "2026-12-27T00:00:10.000Z",
    status: "completed",
    executions: overrides.executions,
    reviews: [],
  };
}

test("compareHostPair evaluates auto-trigger positive and negative cases without invalidating pairs", () => {
  const posHit = compareHostPair(makeGroup({
    invocationMode: "auto",
    expectTrigger: true,
    trials: 1,
    executions: [
      makeExecution({ skillEnabled: false, loadEvidence: "not-observed" }),
      makeExecution({ skillEnabled: true, loadEvidence: "observed" }),
    ],
  }), "claude-code");
  assert.equal(posHit.comparable, true);
  assert.equal(posHit.triggerAssessment?.outcome, "hit");

  const posMiss = compareHostPair(makeGroup({
    invocationMode: "auto",
    expectTrigger: true,
    trials: 1,
    executions: [
      makeExecution({ skillEnabled: false, loadEvidence: "not-observed" }),
      makeExecution({ skillEnabled: true, loadEvidence: "not-observed" }),
    ],
  }), "claude-code");
  assert.equal(posMiss.comparable, true);
  assert.equal(posMiss.triggerAssessment?.outcome, "missed");

  const negIgnore = compareHostPair(makeGroup({
    invocationMode: "auto",
    expectTrigger: false,
    trials: 1,
    executions: [
      makeExecution({ skillEnabled: false, loadEvidence: "not-observed" }),
      makeExecution({ skillEnabled: true, loadEvidence: "not-observed" }),
    ],
  }), "claude-code");
  assert.equal(negIgnore.comparable, true);
  assert.equal(negIgnore.triggerAssessment?.outcome, "correct-ignore");

  const negFp = compareHostPair(makeGroup({
    invocationMode: "auto",
    expectTrigger: false,
    trials: 1,
    executions: [
      makeExecution({ skillEnabled: false, loadEvidence: "not-observed" }),
      makeExecution({ skillEnabled: true, loadEvidence: "observed" }),
    ],
  }), "claude-code");
  assert.equal(negFp.comparable, true);
  assert.equal(negFp.triggerAssessment?.outcome, "false-positive");
});

test("compareHostPair aggregates multi-trial pass@k, pass^k, duration, and token averages", () => {
  const group = makeGroup({
    invocationMode: "explicit",
    expectTrigger: true,
    trials: 3,
    executions: [
      makeExecution({ trialIndex: 1, skillEnabled: false, checks: [{ checkId: "c1", status: "failed", evidence: "" }], durationMs: 1000, usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, totalTokens: 120, costUsd: null } }),
      makeExecution({ trialIndex: 1, skillEnabled: true, loadEvidence: "observed", checks: [{ checkId: "c1", status: "passed", evidence: "" }], durationMs: 2000, usage: { inputTokens: 200, outputTokens: 40, cachedInputTokens: 0, totalTokens: 240, costUsd: null } }),
      makeExecution({ trialIndex: 2, skillEnabled: false, checks: [{ checkId: "c1", status: "failed", evidence: "" }], durationMs: 2000, usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, totalTokens: 120, costUsd: null } }),
      makeExecution({ trialIndex: 2, skillEnabled: true, loadEvidence: "observed", checks: [{ checkId: "c1", status: "passed", evidence: "" }], durationMs: 4000, usage: { inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, totalTokens: 300, costUsd: null } }),
      makeExecution({ trialIndex: 3, skillEnabled: false, checks: [{ checkId: "c1", status: "passed", evidence: "" }], durationMs: 3000, usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, totalTokens: 120, costUsd: null } }),
      makeExecution({ trialIndex: 3, skillEnabled: true, loadEvidence: "observed", checks: [{ checkId: "c1", status: "failed", evidence: "" }], durationMs: 3000, usage: { inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, totalTokens: 300, costUsd: null } }),
    ],
  });

  const result = compareHostPair(group, "claude-code");
  assert.equal(result.comparable, true);
  assert.equal(result.checks[0]?.baselinePassed, 1);
  assert.equal(result.checks[0]?.skillPassed, 2);
  assert.equal(result.checks[0]?.comparableTrials, 3);
  assert.equal(result.checks[0]?.baseline, "mixed");
  assert.equal(result.checks[0]?.skill, "mixed");
  assert.equal(result.checks[0]?.judgment, "improved");
  assert.equal(result.stats?.trials, 3);
  assert.equal(result.stats?.comparableTrials, 3);
  assert.equal(result.stats?.skillPassAtK, true);
  assert.equal(result.stats?.skillPassAllK, false);
  assert.equal(result.stats?.avgBaselineDurationMs, 2000);
  assert.equal(result.stats?.avgSkillDurationMs, 3000);
  assert.equal(result.stats?.avgBaselineTokens, 120);
  assert.equal(result.stats?.avgSkillTokens, 280);
});

test("evaluateCiGate and renderHtmlReport enforce policies and escape untrusted HTML", () => {
  const regressedCase: CliCaseReport = {
    caseId: "c-reg",
    caseName: "Regression <script>alert(1)</script>",
    invocationMode: "explicit",
    expectTrigger: true,
    trials: 1,
    skillDigest: "a".repeat(64),
    fixtureDigest: "b".repeat(64),
    status: "completed",
    comparisons: [{
      host: "codex",
      comparable: true,
      reason: "ok",
      checks: [{ checkId: "c1", baseline: "passed", skill: "failed", judgment: "regressed" }],
    }],
    executions: [makeExecution({ host: "codex", skillEnabled: true, finalAnswer: "<img src=x onerror=alert(2)>", checks: [{ checkId: "c1", status: "failed", evidence: "" }] })],
    diffs: {},
  };

  assert.equal(evaluateCiGate([regressedCase], "none").passed, true);
  assert.equal(evaluateCiGate([regressedCase], "regression").passed, false);
  assert.equal(evaluateCiGate([regressedCase], "invalid").passed, false);
  assert.equal(evaluateCiGate([regressedCase], "failure").passed, false);

  const report = buildCliReport("/tmp/skill-eval.yaml", "regression", [regressedCase]);
  const html = renderHtmlReport(report);
  assert.match(html, /CI 门禁未通过/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img src=x onerror=alert\(2\)>/);
  assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
});

test("loadSuiteConfig and CLI init/validate/preflight/run work end-to-end with mock hosts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "skillstudio-cli-"));
  const skillDir = path.join(dir, "my-skill");
  const projectDir = path.join(dir, "sample-project");
  const outputDir = path.join(dir, "out");
  await mkdir(skillDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(skillDir, "SKILL.md"), "---\nname: my-skill\ndescription: Demo skill\n---\n\n# Demo\n", "utf8");
  await writeFile(path.join(projectDir, "README.md"), "# Sample\n", "utf8");

  const capture = () => {
    let out = "";
    let err = "";
    return {
      stdout: (text: string) => { out += text; },
      stderr: (text: string) => { err += text; },
      get out() { return out; },
      get err() { return err; },
    };
  };

  try {
    const initIo = capture();
    assert.equal(await runCli(["init"], { cwd: dir, ...initIo }), 0);
    const guardIo = capture();
    assert.equal(await runCli(["init"], { cwd: dir, ...guardIo }), 1);
    const forceIo = capture();
    assert.equal(await runCli(["init", "--force"], { cwd: dir, ...forceIo }), 0);

    const parsedTemplate = await loadSuiteConfig(undefined, dir);
    assert.equal(parsedTemplate.cases.length, 3);
    assert.equal(parsedTemplate.cases[1]?.input.invocationMode, "auto");
    assert.equal(parsedTemplate.cases[2]?.input.expectTrigger, false);

    // Verify JSON config support too.
    const jsonConfigPath = path.join(dir, "custom.json");
    await writeFile(jsonConfigPath, JSON.stringify({
      version: 1,
      skill: "./my-skill",
      project: "./sample-project",
      hosts: ["claude-code"],
      models: { "claude-code": "sonnet" },
      cases: [{
        id: "json-case",
        name: "JSON Case",
        invocationMode: "auto",
        expectTrigger: true,
        task: "Check repo",
        expected: "Triggered",
        checks: [{ id: "c1", kind: "answer-contains", value: "ok" }],
      }],
    }), "utf8");
    const jsonConfig = await loadSuiteConfig("custom.json", dir);
    assert.equal(jsonConfig.cases[0]?.id, "json-case");

    const valIo = capture();
    assert.equal(await runCli(["validate", "skill-eval.yaml", "--json"], { cwd: dir, ...valIo }), 0);
    assert.equal(JSON.parse(valIo.out).valid, true);

    const mockDiscover = async (host: "codex" | "claude-code") => ({
      executable: process.execPath,
      prefix: [],
      version: host === "codex" ? "codex 1.0" : "claude 2.0",
      authentication: "ready" as const,
    });

    const dryIo = capture();
    assert.equal(await runCli(["run", "custom.json", "--dry-run", "--trials", "2", "--json"], {
      cwd: dir,
      discoverHost: mockDiscover,
      ...dryIo,
    }), 0);
    const dryPayload = JSON.parse(dryIo.out) as { ready: boolean; cases: Array<{ plannedExecutions: number }> };
    assert.equal(dryPayload.ready, true);
    assert.equal(dryPayload.cases[0]?.plannedExecutions, 4);

    // Run with mocked executor returning auto-trigger hit (exit 0).
    const passIo = capture();
    const passCode = await runCli(["run", "custom.json", "--output", outputDir, "--fail-on", "regression", "--json"], {
      cwd: dir,
      discoverHost: mockDiscover,
      executeGroup: async (prepared) => makeGroup({
        invocationMode: "auto",
        expectTrigger: true,
        trials: 1,
        executions: [
          makeExecution({ skillEnabled: false, loadEvidence: "not-observed", hostVersion: "claude 2.0", modelId: "sonnet", configuration: "cfg" }),
          makeExecution({ skillEnabled: true, loadEvidence: "observed", hostVersion: "claude 2.0", modelId: "sonnet", configuration: "cfg" }),
        ],
      }),
      ...passIo,
    });
    assert.equal(passCode, 0);
    const reportJson = JSON.parse(await readFile(path.join(outputDir, "report.json"), "utf8")) as { gatePassed: boolean };
    assert.equal(reportJson.gatePassed, true);
    const reportHtml = await readFile(path.join(outputDir, "report.html"), "utf8");
    assert.match(reportHtml, /CI 门禁通过/);

    // Verify default template renders valid YAML.
    const rawTemplate = renderDefaultConfigTemplate();
    assert.equal((parseYaml(rawTemplate) as { version: number }).version, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
