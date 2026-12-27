import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { EvaluationExecution, EvaluationRunGroup } from "@skillstudio/contracts";
import { evaluateChecks } from "../apps/connector/src/evaluation/checks.js";
import { buildExecutionDiffs } from "../apps/connector/src/evaluation/diff.js";
import { discoverHostCommand } from "../apps/connector/src/evaluation/hosts.js";
import { inspectEvaluationEvent } from "../apps/connector/src/evaluation/runner.js";
import { EvaluationService } from "../apps/connector/src/evaluation/service.js";
import { hashFixtureDirectory, hashSkillDirectory, snapshotFixture, snapshotSkill } from "../apps/connector/src/evaluation/snapshot.js";
import { parseCaseInput } from "../apps/connector/src/evaluation/validation.js";
import { createConnectorServer } from "../apps/connector/src/http/server.js";
import { RuleRepository } from "../apps/connector/src/rules/repository.js";
import { App } from "../apps/web/src/App.js";
import {
  extractBootstrapTokenFromHash,
  formatCommandArgsInput,
  formatDuration,
  formatUsageSummary,
  parseCommandArgsInput,
} from "../apps/web/src/features/evaluation/EvaluationPage.js";

test("discoverHostCommand supports POSIX candidates, symlinks, and missing CLIs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "skillstudio-hosts-"));
  try {
    const fakeCli = path.join(dir, "codex-real");
    await writeFile(fakeCli, "#!/bin/sh\n", { mode: 0o755 });
    const fakeLink = path.join(dir, "codex-link");
    let linkPath = fakeCli;
    try {
      await symlink(fakeCli, fakeLink);
      linkPath = fakeLink;
    } catch { /* Windows without symlink privilege falls back to real file. */ }

    const found = await discoverHostCommand("codex", {
      platform: "darwin",
      resolveCandidates: async () => [{ executable: linkPath, prefix: [] }],
      capture: async (_exe, args) => {
        if (args.includes("--version")) return { code: 0, stdout: "codex-cli 0.160.0\n", stderr: "" };
        if (args.includes("--help")) {
          return { code: 0, stdout: "--json --ephemeral --ignore-user-config --skip-git-repo-check", stderr: "" };
        }
        return { code: 0, stdout: "logged in", stderr: "" };
      },
    });
    assert.ok(found);
    assert.equal(found.version, "codex-cli 0.160.0");
    assert.equal(found.authentication, "ready");

    const missing = await discoverHostCommand("claude-code", {
      platform: "linux",
      resolveCandidates: async () => [],
      capture: async () => ({ code: 1, stdout: "", stderr: "not found" }),
    });
    assert.equal(missing, null);

    const winShim = await discoverHostCommand("claude-code", {
      platform: "win32",
      resolveCandidates: async () => [{ executable: fakeCli, prefix: [] }],
      capture: async (_exe, args) => {
        if (args.includes("--version")) return { code: 0, stdout: "claude 2.0.0\n", stderr: "" };
        if (args.includes("--help")) {
          return { code: 0, stdout: "--print --output-format --setting-sources --restricted --permission-prompts", stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: "" };
      },
    });
    assert.ok(winShim);
    assert.equal(winShim.version, "claude 2.0.0");
    assert.equal(winShim.authentication, "blocked");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseCaseInput accepts single host, both hosts, allowBash, and rejects empty hosts", () => {
  const base = {
    name: "Check auth bug",
    skillRuleId: "rule-1",
    codexModel: "gpt-5-codex",
    claudeModel: "sonnet",
    projectPath: path.resolve("."),
    task: "Inspect and fix the bug.",
    expected: "Auth check exists.",
    prohibited: "",
    checks: [{ id: "c1", kind: "file-exists", target: "src/index.ts" }],
    humanChecks: ["Is explanation clear?"],
    timeoutSeconds: 120,
    writePolicy: "read-only" as const,
  };

  const defaultHosts = parseCaseInput(base);
  assert.deepEqual(defaultHosts?.hosts, ["codex", "claude-code"]);
  assert.equal(defaultHosts?.allowBash, false);

  const codexOnly = parseCaseInput({ ...base, hosts: ["codex"], claudeModel: "" });
  assert.deepEqual(codexOnly?.hosts, ["codex"]);
  assert.equal(codexOnly?.claudeModel, "");

  const claudeOnly = parseCaseInput({ ...base, hosts: ["claude-code"], codexModel: "", allowBash: true });
  assert.deepEqual(claudeOnly?.hosts, ["claude-code"]);
  assert.equal(claudeOnly?.allowBash, true);

  assert.equal(parseCaseInput({ ...base, hosts: [] }), null);
  assert.equal(parseCaseInput({ ...base, hosts: ["codex", "codex"] }), null);
  assert.equal(parseCaseInput({ ...base, hosts: ["codex"], codexModel: "" }), null);
  assert.equal(parseCaseInput({ ...base, hosts: ["claude-code"], claudeModel: "" }), null);
  assert.equal(parseCaseInput({ ...base, allowBash: "yes" }), null);
});

test("evaluateChecks captures exit code and stderr/stdout snippet for command checks", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "skillstudio-checks-"));
  try {
    const results = await evaluateChecks([
      {
        id: "cmd-fail",
        kind: "command",
        target: process.execPath,
        value: JSON.stringify(["-e", "console.error('AssertionError: expected 1 to equal 2'); process.exit(3);"]),
      },
      {
        id: "cmd-pass",
        kind: "command",
        target: process.execPath,
        value: JSON.stringify(["-e", "console.log('all green');"]),
      },
    ], dir, dir, "");
    assert.equal(results[0]?.status, "failed");
    assert.match(results[0]?.evidence ?? "", /exit 3/);
    assert.match(results[0]?.evidence ?? "", /AssertionError: expected 1 to equal 2/);
    assert.equal(results[1]?.status, "passed");
    assert.match(results[1]?.evidence ?? "", /exit 0/);
    assert.match(results[1]?.evidence ?? "", /all green/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("inspectEvaluationEvent captures usage telemetry and POSIX skill reads", () => {
  const claudeExecution: EvaluationExecution = {
    id: "e1",
    host: "claude-code",
    skillEnabled: true,
    status: "running",
    startedAt: null,
    finishedAt: null,
    hostVersion: "claude 2.0",
    modelId: "sonnet",
    configuration: "test",
    workDirectory: "/tmp/work",
    stdoutPath: "/tmp/out",
    stderrPath: "/tmp/err",
    finalAnswer: "",
    exitCode: null,
    loadEvidence: "unknown",
    changedFiles: [],
    checks: [],
    error: null,
  };
  inspectEvaluationEvent(
    "claude-code",
    JSON.stringify({
      type: "result",
      result: "Done!",
      usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 400 },
      total_cost_usd: 0.0125,
    }),
    "review-pr",
    claudeExecution,
  );
  assert.equal(claudeExecution.finalAnswer, "Done!");
  assert.deepEqual(claudeExecution.usage, {
    inputTokens: 1200,
    outputTokens: 300,
    cachedInputTokens: 400,
    totalTokens: 1500,
    costUsd: 0.0125,
  });

  const codexExecution: EvaluationExecution = { ...claudeExecution, id: "e2", host: "codex", finalAnswer: "", usage: null, loadEvidence: "unknown" };
  inspectEvaluationEvent(
    "codex",
    JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: "cat .agents/skills/review-pr/SKILL.md" },
    }),
    "review-pr",
    codexExecution,
  );
  inspectEvaluationEvent(
    "codex",
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 100, cached_input_tokens: 50 } }),
    "review-pr",
    codexExecution,
  );
  inspectEvaluationEvent(
    "codex",
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 200, output_tokens: 50, cached_input_tokens: 25 } }),
    "review-pr",
    codexExecution,
  );
  assert.equal(codexExecution.loadEvidence, "observed");
  assert.deepEqual(codexExecution.usage, {
    inputTokens: 700,
    outputTokens: 150,
    cachedInputTokens: 75,
    totalTokens: 850,
    costUsd: null,
  });
});

test("hashSkillDirectory and hashFixtureDirectory match snapshot digests without writing files", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "skillstudio-hash-"));
  try {
    const skillSrc = path.join(base, "skill-src");
    const skillDst = path.join(base, "skill-dst");
    await mkdir(skillSrc, { recursive: true });
    await writeFile(path.join(skillSrc, "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\n\n# Demo\n", "utf8");
    const fixtureSrc = path.join(base, "fixture-src");
    const fixtureDst = path.join(base, "fixture-dst");
    await mkdir(path.join(fixtureSrc, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(fixtureSrc, "src"), { recursive: true });
    await writeFile(path.join(fixtureSrc, "src", "app.ts"), "export const x = 1;\n", "utf8");
    await writeFile(path.join(fixtureSrc, "node_modules", "pkg", "index.js"), "ignored", "utf8");

    const skillHash = await hashSkillDirectory(skillSrc);
    const skillCopy = await snapshotSkill(skillSrc, skillDst);
    assert.equal(skillHash.digest, skillCopy.digest);
    assert.deepEqual(skillHash.files, skillCopy.files);

    const fixtureHash = await hashFixtureDirectory(fixtureSrc);
    const fixtureCopy = await snapshotFixture(fixtureSrc, fixtureDst);
    assert.equal(fixtureHash.digest, fixtureCopy.digest);
    assert.deepEqual(fixtureHash.files, fixtureCopy.files);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("buildExecutionDiffs handles added, modified, deleted, binary files, and rejects path traversal", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "skillstudio-diff-"));
  try {
    const fixture = path.join(base, "fixture");
    const work = path.join(base, "work");
    await mkdir(fixture, { recursive: true });
    await mkdir(work, { recursive: true });

    await writeFile(path.join(fixture, "mod.txt"), "line1\nold\nline3\n", "utf8");
    await writeFile(path.join(work, "mod.txt"), "line1\nnew\nline3\n", "utf8");
    await writeFile(path.join(work, "added.txt"), "hello\n", "utf8");
    await writeFile(path.join(fixture, "deleted.txt"), "bye\n", "utf8");
    await writeFile(path.join(work, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    await writeFile(path.join(base, "outside.txt"), "secret", "utf8");

    const diffs = await buildExecutionDiffs(fixture, work, ["mod.txt", "added.txt", "deleted.txt", "bin.dat", "../outside.txt"]);
    assert.equal(diffs.length, 4);
    const mod = diffs.find((item) => item.path === "mod.txt");
    assert.equal(mod?.status, "modified");
    assert.match(mod?.diff ?? "", /-old\n\+new/);
    assert.equal(diffs.find((item) => item.path === "added.txt")?.status, "added");
    assert.equal(diffs.find((item) => item.path === "deleted.txt")?.status, "deleted");
    assert.equal(diffs.find((item) => item.path === "bin.dat")?.status, "binary");
    assert.equal(diffs.some((item) => item.path.includes("outside")), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("HTTP evaluation diff and delete endpoints return diffs, reject active deletes, and clean up disk", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "skillstudio-eval-http-"));
  const rulesRoot = path.join(base, "rules");
  const dataDir = path.join(base, "data");
  await mkdir(path.join(rulesRoot, "demo"), { recursive: true });
  await writeFile(path.join(rulesRoot, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo\n---\n\n# Demo\n", "utf8");

  const rules = new RuleRepository();
  const evaluation = new EvaluationService(rules, dataDir);
  const connector = createConnectorServer({
    port: 0,
    bootstrapToken: "eval-token",
    rules,
    evaluation,
  });
  await connector.restore();
  const port = await connector.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const pair = await fetch(`${baseUrl}/api/bootstrap`, {
      method: "POST",
      headers: { Authorization: "Bearer eval-token", "Content-Type": "application/json" },
      body: JSON.stringify({ roots: [rulesRoot] }),
    });
    assert.equal(pair.status, 201);
    const cookie = pair.headers.get("set-cookie")!.split(";", 1)[0]!;
    const headers = { Cookie: cookie, Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" };

    const sessionRes = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } });
    assert.equal(sessionRes.status, 200);
    // Retrieve the owner session ID stored by the connector server via a saved case.
    const ruleSummary = rules.listRules()[0]!;
    const createdCase = await fetch(`${baseUrl}/api/evaluation/cases`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Single host case",
        skillRuleId: ruleSummary.id,
        hosts: ["claude-code"],
        codexModel: "",
        claudeModel: "sonnet",
        allowBash: true,
        projectPath: rulesRoot,
        task: "Check skill",
        expected: "Looks good",
        prohibited: "",
        checks: [{ id: "c1", kind: "file-exists", target: "demo/SKILL.md" }],
        humanChecks: [],
        timeoutSeconds: 60,
        writePolicy: "read-only",
      }),
    });
    assert.equal(createdCase.status, 201);
    const caseData = (await createdCase.json() as { data: { id: string; ownerSessionId: string; revision: number } }).data;
    const owner = caseData.ownerSessionId;

    const groupId = randomUUID();
    const execId = randomUUID();
    const fixtureDir = path.join(dataDir, "evaluation", "prepared", randomUUID(), "fixture");
    const workDir = path.join(dataDir, "evaluation", "runs", groupId, `claude-code-skill-${execId}`);
    await mkdir(fixtureDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await writeFile(path.join(fixtureDir, "a.txt"), "before\n", "utf8");
    await writeFile(path.join(workDir, "a.txt"), "after\n", "utf8");

    const group: EvaluationRunGroup = {
      id: groupId,
      ownerSessionId: owner,
      caseId: caseData.id,
      caseRevision: caseData.revision,
      caseSnapshot: evaluation.getCase(owner, caseData.id)!,
      skillDigest: "a".repeat(64),
      fixtureDigest: "b".repeat(64),
      skillSnapshotPath: fixtureDir,
      fixtureSnapshotPath: fixtureDir,
      createdAt: new Date().toISOString(),
      completedAt: null,
      status: "running",
      executions: [{
        id: execId,
        host: "claude-code",
        skillEnabled: true,
        status: "succeeded",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        hostVersion: "claude 2.0",
        modelId: "sonnet",
        configuration: "test",
        workDirectory: workDir,
        stdoutPath: `${workDir}.stdout.jsonl`,
        stderrPath: `${workDir}.stderr.txt`,
        finalAnswer: "ok",
        exitCode: 0,
        loadEvidence: "observed",
        changedFiles: ["a.txt"],
        checks: [],
        error: null,
      }],
      reviews: [],
    };
    await evaluation.store.saveRunGroup(group);

    const diffRes = await fetch(`${baseUrl}/api/evaluation/run-groups/${groupId}/executions/${execId}/diff`, { headers: { Cookie: cookie } });
    assert.equal(diffRes.status, 200);
    const diffData = (await diffRes.json() as { data: Array<{ path: string; status: string; diff: string }> }).data;
    assert.equal(diffData[0]?.path, "a.txt");
    assert.equal(diffData[0]?.status, "modified");
    assert.match(diffData[0]?.diff ?? "", /-before\n\+after/);

    const activeDelete = await fetch(`${baseUrl}/api/evaluation/run-groups/${groupId}`, { method: "DELETE", headers });
    assert.equal(activeDelete.status, 409);

    group.status = "completed";
    group.completedAt = new Date().toISOString();
    await evaluation.store.saveRunGroup(group);

    const deleted = await fetch(`${baseUrl}/api/evaluation/run-groups/${groupId}`, { method: "DELETE", headers });
    assert.equal(deleted.status, 200);
    assert.equal(evaluation.getGroup(owner, groupId), null);
  } finally {
    await connector.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("web evaluation helpers and App shell render cleanly", () => {
  assert.equal(extractBootstrapTokenFromHash("#bootstrap=abc_123-xyz"), "abc_123-xyz");
  assert.equal(extractBootstrapTokenFromHash("#foo=1&bootstrap=tok"), "tok");
  assert.equal(extractBootstrapTokenFromHash("#bootstrap=bad%20token"), null);
  assert.equal(extractBootstrapTokenFromHash(""), null);

  assert.equal(parseCommandArgsInput("test --runInBand"), JSON.stringify(["test", "--runInBand"]));
  assert.equal(parseCommandArgsInput('["test", "a b"]'), JSON.stringify(["test", "a b"]));
  assert.equal(parseCommandArgsInput('-e "console.log(1)"'), JSON.stringify(["-e", "console.log(1)"]));
  assert.equal(parseCommandArgsInput(""), "[]");
  assert.equal(formatCommandArgsInput('["test","--watch"]'), "test --watch");
  assert.equal(formatDuration(450), "450 ms");
  assert.equal(formatDuration(12_500), "12.5 秒");
  assert.equal(formatDuration(125_000), "2 分 5 秒");
  assert.equal(formatUsageSummary({ inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0, totalTokens: 1200, costUsd: 0.05 }), "1,200 tokens · $0.0500");

  const markup = renderToStaticMarkup(createElement(App));
  assert.match(markup, /Skill 效果验证/);
  assert.match(markup, /规则库/);
  assert.match(markup, /工具适配器/);
  assert.match(markup, /正在恢复已配对会话/);
  assert.doesNotMatch(markup, /Harness 能力|M0 边界/);
});
