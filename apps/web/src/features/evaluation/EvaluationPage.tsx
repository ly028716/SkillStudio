import React, { useEffect, useMemo, useState } from "react";
import type {
  EvaluationCaseInput,
  EvaluationCaseRevision,
  EvaluationCheckDefinition,
  EvaluationFileDiff,
  EvaluationHost,
  EvaluationInvocationMode,
  EvaluationPreflight,
  EvaluationRunGroup,
  EvaluationTriggerOutcome,
  EvaluationUsage,
  RootSuggestionId,
  RuleRootSuggestion,
  RuleSummary,
} from "@skillstudio/contracts";
import type { ConnectorSessionClient } from "../../api/client.js";
import { createEvaluationClient, type EvaluationGroupDetail } from "../../api/evaluation.js";
import {
  canPairRules,
  pairAndLoadRules,
  pairingErrorMessage,
  PairingRootSuggestions,
} from "../rules/RulesLibraryPage.js";

type Screen = "home" | "case" | "ready" | "progress" | "results";
type ReviewDraft = { note: string; evidence: string };

const allHosts: EvaluationHost[] = ["codex", "claude-code"];
const hostName: Record<EvaluationHost, string> = { codex: "Codex", "claude-code": "Claude Code" };
const checkName: Record<EvaluationCheckDefinition["kind"], string> = {
  "file-exists": "文件存在",
  "file-unchanged": "文件未改变",
  "text-contains": "文件包含文本",
  "text-excludes": "文件不含文本",
  "answer-contains": "回答包含文本",
  "answer-excludes": "回答不含文本",
  command: "验证命令",
};
const statusName: Record<string, string> = {
  queued: "等待中",
  running: "运行中",
  succeeded: "已完成",
  failed: "运行失败",
  "timed-out": "已超时",
  canceled: "已取消",
  interrupted: "已中断",
  blocked: "受阻",
  passed: "通过",
  unknown: "无法判断",
  improved: "本案例有改善证据",
  regressed: "本案例出现退步",
  "no-improvement": "本案例未观察到改善",
  "insufficient-evidence": "证据不足",
  "invalid-comparison": "对照无效",
};

const triggerOutcomeLabel: Record<EvaluationTriggerOutcome, string> = {
  hit: "正例命中",
  missed: "漏触发",
  "false-positive": "误触发",
  "correct-ignore": "正确忽略",
  partial: "部分触发",
  unknown: "无法判断",
};
const invocationModeLabel: Record<EvaluationInvocationMode, string> = {
  explicit: "显式调用",
  auto: "自动触发",
};

const emptyCheck = (): EvaluationCheckDefinition => ({ id: crypto.randomUUID(), kind: "file-exists", target: "" });
const emptyCase = (): EvaluationCaseInput => ({
  name: "",
  skillRuleId: "",
  hosts: ["codex", "claude-code"],
  codexModel: "",
  claudeModel: "",
  allowBash: false,
  invocationMode: "explicit",
  expectTrigger: true,
  trials: 1,
  projectPath: "",
  task: "",
  expected: "",
  prohibited: "",
  checks: [emptyCheck()],
  humanChecks: [],
  timeoutSeconds: 300,
  writePolicy: "read-only",
});

export function extractBootstrapTokenFromHash(hash: string): string | null {
  if (!hash) return null;
  const cleaned = hash.startsWith("#") ? hash.slice(1) : hash;
  const match = /(?:^|&)bootstrap=([^&]+)/.exec(cleaned);
  if (!match?.[1]) return null;
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return /^[A-Za-z0-9._~-]{1,256}$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function splitShellWords(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let hasToken = false;
  for (const ch of input) {
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (escaping) current += "\\";
  if (hasToken) args.push(current);
  return args;
}

export function parseCommandArgsInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "[]";
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return JSON.stringify(parsed);
      }
    } catch { /* Fall back to plain argument splitting. */ }
  }
  return JSON.stringify(splitShellWords(trimmed));
}

export function formatCommandArgsInput(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed.map((arg) => (arg === "" || /\s|["']/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");
    }
  } catch { /* Keep original text. */ }
  return raw;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "未知";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return `${minutes} 分 ${rest} 秒`;
}

export function formatUsageSummary(usage: EvaluationUsage | null | undefined): string {
  if (!usage) return "未上报";
  const parts: string[] = [];
  if (usage.totalTokens !== null) parts.push(`${usage.totalTokens.toLocaleString()} tokens`);
  else if (usage.inputTokens !== null || usage.outputTokens !== null) {
    parts.push(`入 ${usage.inputTokens ?? 0} / 出 ${usage.outputTokens ?? 0}`);
  }
  if (usage.costUsd !== null) parts.push(`$${usage.costUsd.toFixed(4)}`);
  return parts.length > 0 ? parts.join(" · ") : "未上报";
}

function selectedHostsOf(input: Pick<EvaluationCaseInput, "hosts">): EvaluationHost[] {
  return input.hosts && input.hosts.length > 0 ? input.hosts : allHosts;
}

function reviewKey(targetHost: EvaluationHost, skillEnabled: boolean, trialIndex: number, index: number): string {
  return `${targetHost}:${skillEnabled ? "skill" : "baseline"}:t${trialIndex}:${index}`;
}

function buildReviewDrafts(detail: EvaluationRunGroup): Record<string, ReviewDraft> {
  const next: Record<string, ReviewDraft> = {};
  for (const item of detail.reviews) {
    next[reviewKey(item.host, item.skillEnabled, item.trialIndex ?? 1, item.checkIndex)] = { note: item.note, evidence: item.evidence };
  }
  return next;
}

function manualRootPaths(input: string): string[] {
  return input.split(/[\r\n,;]/).map((root) => root.trim()).filter(Boolean);
}

function DiffLines({ diff }: { diff: string }) {
  return (
    <pre className="eval-diff-code">
      {diff.split("\n").map((line, idx) => {
        const cls = line.startsWith("+++") || line.startsWith("---")
          ? "diff-meta"
          : line.startsWith("@@")
            ? "diff-hunk"
            : line.startsWith("+")
              ? "diff-add"
              : line.startsWith("-")
                ? "diff-del"
                : "diff-ctx";
        return <span key={idx} className={cls}>{line}{"\n"}</span>;
      })}
    </pre>
  );
}

export function EvaluationPage({ rulesApi, connectorBaseUrl }: { rulesApi: ConnectorSessionClient; connectorBaseUrl: string }) {
  const api = useMemo(() => createEvaluationClient(fetch, connectorBaseUrl), [connectorBaseUrl]);
  const [screen, setScreen] = useState<Screen>("home");
  const [skills, setSkills] = useState<RuleSummary[]>([]);
  const [cases, setCases] = useState<EvaluationCaseRevision[]>([]);
  const [groups, setGroups] = useState<EvaluationRunGroup[]>([]);
  const [draft, setDraft] = useState<EvaluationCaseInput>(emptyCase);
  const [commandArgsDrafts, setCommandArgsDrafts] = useState<Record<string, string>>({});
  const [humanChecksDraft, setHumanChecksDraft] = useState("");
  const [currentCase, setCurrentCase] = useState<EvaluationCaseRevision | null>(null);
  const [preflight, setPreflight] = useState<EvaluationPreflight | null>(null);
  const [group, setGroup] = useState<EvaluationGroupDetail | null>(null);
  const [host, setHost] = useState<EvaluationHost>("codex");
  const [selectedTrial, setSelectedTrial] = useState<number>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [paired, setPaired] = useState<boolean | null>(null);
  const [log, setLog] = useState<{ title: string; text: string } | null>(null);
  const [diffModal, setDiffModal] = useState<{ title: string; files: EvaluationFileDiff[] } | null>(null);
  const [reviewDrafts, setReviewDrafts] = useState<Record<string, ReviewDraft>>({});

  // Inline pairing state
  const [bootstrapToken, setBootstrapToken] = useState("");
  const [manualRootsInput, setManualRootsInput] = useState("");
  const [rootSuggestions, setRootSuggestions] = useState<RuleRootSuggestion[]>([]);
  const [selectedSuggestionIds, setSelectedSuggestionIds] = useState<RootSuggestionId[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [pairingNotice, setPairingNotice] = useState("");

  async function loadSuggestions(token: string): Promise<void> {
    const trimmed = token.trim();
    if (!trimmed) return;
    setLoadingSuggestions(true);
    setPairingNotice("");
    try {
      const items = await rulesApi.getRootSuggestions(trimmed);
      setRootSuggestions(items);
      if (items.every((item) => !item.available)) {
        setPairingNotice("未检测到可用的常见目录，请在下方手动输入 Skill 目录绝对路径。");
      }
    } catch {
      setRootSuggestions([]);
      setPairingNotice("未能读取目录建议，请确认 Bootstrap Token 是否仍在 60 秒有效期内。");
    } finally {
      setLoadingSuggestions(false);
    }
  }

  async function refresh(): Promise<void> {
    try {
      await rulesApi.restoreSession();
      const [found, savedCases, savedGroups] = await Promise.all([
        rulesApi.getRules({ format: "skill" }),
        api.listCases(),
        api.listGroups(),
      ]);
      setSkills(found);
      setCases(savedCases);
      setGroups(savedGroups);
      setPaired(true);
      setError("");
    } catch (reason) {
      setPaired(false);
      setError(reason instanceof Error ? reason.message : "无法连接本机 Connector。");
    }
  }

  useEffect(() => {
    const hashToken = typeof window !== "undefined" ? extractBootstrapTokenFromHash(window.location.hash) : null;
    if (hashToken && typeof window !== "undefined") {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      setBootstrapToken(hashToken);
      void loadSuggestions(hashToken);
    }
    void refresh();
  }, []);

  useEffect(() => {
    if (screen !== "progress" || !group) return;
    let alive = true;
    const timer = setInterval(() => {
      void api.getGroup(group.id).then((next) => {
        if (!alive) return;
        setGroup(next);
        if (next.status !== "running" && next.status !== "queued") {
          setReviewDrafts(buildReviewDrafts(next));
          setScreen("results");
          void api.listGroups().then((items) => { if (alive) setGroups(items); });
        }
      }).catch((reason: unknown) => { if (alive) setError(reason instanceof Error ? reason.message : "无法读取运行状态。"); });
    }, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [screen, group?.id]);

  async function action(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError("");
    try { await work(); } catch (reason) { setError(reason instanceof Error ? reason.message : "操作失败。"); }
    finally { setBusy(false); }
  }

  async function submitPairing(): Promise<void> {
    await action(async () => {
      try {
        await pairAndLoadRules(rulesApi, bootstrapToken.trim(), manualRootPaths(manualRootsInput), selectedSuggestionIds);
        setBootstrapToken("");
        setRootSuggestions([]);
        setSelectedSuggestionIds([]);
        setManualRootsInput("");
        await refresh();
      } catch (reason) {
        throw new Error(pairingErrorMessage(reason));
      }
    });
  }

  function toggleHost(target: EvaluationHost): void {
    const current = selectedHostsOf(draft);
    if (current.includes(target)) {
      if (current.length === 1) return;
      setDraft({ ...draft, hosts: current.filter((item) => item !== target) });
      return;
    }
    setDraft({ ...draft, hosts: allHosts.filter((item) => item === target || current.includes(item)) });
  }

  function editCase(value?: EvaluationCaseRevision): void {
    const nextDraft: EvaluationCaseInput = value
      ? {
          name: value.name,
          skillRuleId: value.skillRuleId,
          hosts: selectedHostsOf(value),
          codexModel: value.codexModel ?? "",
          claudeModel: value.claudeModel ?? "",
          allowBash: value.allowBash ?? false,
          invocationMode: value.invocationMode ?? "explicit",
          expectTrigger: value.expectTrigger ?? true,
          trials: value.trials ?? 1,
          projectPath: value.projectPath,
          task: value.task,
          expected: value.expected,
          prohibited: value.prohibited,
          checks: value.checks,
          humanChecks: value.humanChecks,
          timeoutSeconds: value.timeoutSeconds,
          writePolicy: value.writePolicy,
        }
      : { ...emptyCase(), skillRuleId: skills[0]?.id ?? "" };
    const argsMap: Record<string, string> = {};
    for (const check of nextDraft.checks) {
      if (check.kind === "command") argsMap[check.id] = formatCommandArgsInput(check.value);
    }
    setDraft(nextDraft);
    setCommandArgsDrafts(argsMap);
    setCurrentCase(value ?? null);
    setHumanChecksDraft(value?.humanChecks.join("\n") ?? "");
    setPreflight(null);
    setScreen("case");
  }

  async function saveAndPreflight(): Promise<void> {
    await action(async () => {
      const normalizedChecks = draft.checks.map((check) => check.kind === "command"
        ? { ...check, value: parseCommandArgsInput(commandArgsDrafts[check.id] ?? check.value ?? "") }
        : check);
      const selected = selectedHostsOf(draft);
      const saved = await api.saveCase({
        ...draft,
        hosts: selected,
        allowBash: selected.includes("claude-code") ? draft.allowBash === true : false,
        invocationMode: draft.invocationMode ?? "explicit",
        expectTrigger: draft.invocationMode === "auto" ? draft.expectTrigger !== false : true,
        trials: Math.min(10, Math.max(1, Math.round(draft.trials ?? 1))),
        checks: normalizedChecks,
        humanChecks: humanChecksDraft.split("\n").map((item) => item.trim()).filter(Boolean),
      }, currentCase?.id);
      setCurrentCase(saved);
      setCases(await api.listCases());
      setPreflight(await api.preflight(saved.id));
      setScreen("ready");
    });
  }

  async function prepareExisting(value: EvaluationCaseRevision): Promise<void> {
    await action(async () => {
      setCurrentCase(value);
      setPreflight(await api.preflight(value.id));
      setScreen("ready");
    });
  }

  async function openGroup(id: string): Promise<void> {
    await action(async () => {
      const detail = await api.getGroup(id);
      setGroup(detail);
      setReviewDrafts(buildReviewDrafts(detail));
      setSelectedTrial(1);
      const detailHosts = selectedHostsOf(detail.caseSnapshot);
      if (!detailHosts.includes(host)) setHost(detailHosts[0]!);
      setGroups(await api.listGroups());
      setScreen(detail.status === "queued" || detail.status === "running" ? "progress" : "results");
    });
  }

  async function removeGroup(id: string): Promise<void> {
    if (typeof window !== "undefined" && !window.confirm("确定删除此运行记录并清理本机工作副本吗？该操作不可恢复。")) return;
    await action(async () => {
      await api.deleteGroup(id);
      const nextGroups = await api.listGroups();
      setGroups(nextGroups);
      setGroup(null);
      setScreen("home");
    });
  }

  const draftHosts = selectedHostsOf(draft);
  const canSaveCase = !busy
    && !!draft.skillRuleId
    && draftHosts.length > 0
    && (!draftHosts.includes("codex") || !!draft.codexModel.trim())
    && (!draftHosts.includes("claude-code") || !!draft.claudeModel.trim())
    && draft.checks.length > 0;

  const selectedSkill = skills.find((item) => item.id === (currentCase?.skillRuleId ?? draft.skillRuleId));
  const groupHosts = group ? selectedHostsOf(group.caseSnapshot) : allHosts;
  const activeHost = groupHosts.includes(host) ? host : groupHosts[0]!;
  const groupTrialIndices = group
    ? [...new Set(group.executions.filter((item) => item.host === activeHost).map((item) => item.trialIndex ?? 1))].sort((a, b) => a - b)
    : [1];
  const activeTrial = groupTrialIndices.includes(selectedTrial) ? selectedTrial : (groupTrialIndices[0] ?? 1);
  const comparison = group?.comparisons.find((item) => item.host === activeHost);
  const baseline = group?.executions.find((item) => item.host === activeHost && !item.skillEnabled && (item.trialIndex ?? 1) === activeTrial);
  const treatment = group?.executions.find((item) => item.host === activeHost && item.skillEnabled && (item.trialIndex ?? 1) === activeTrial);
  const priorGroup = group
    ? groups.filter((item) => item.caseId === group.caseId && item.id !== group.id && item.createdAt < group.createdAt)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
    : undefined;
  const versionComparable = !!priorGroup && !!group
    && priorGroup.caseRevision === group.caseRevision
    && priorGroup.fixtureDigest === group.fixtureDigest
    && priorGroup.executions.length === group.executions.length
    && priorGroup.executions.every((item) => group.executions.some((next) =>
      next.host === item.host && next.skillEnabled === item.skillEnabled && next.hostVersion === item.hostVersion
      && next.modelId === item.modelId && next.configuration === item.configuration))
    && priorGroup.executions.every((item) => item.status === "succeeded")
    && group.executions.every((item) => item.status === "succeeded")
    && priorGroup.executions.filter((item) => item.skillEnabled).every((item) => item.loadEvidence === "observed")
    && group.executions.filter((item) => item.skillEnabled).every((item) => item.loadEvidence === "observed");

  function updateReviewDraft(targetKey: string, patch: Partial<ReviewDraft>): void {
    setReviewDrafts((prev) => ({
      ...prev,
      [targetKey]: { ...(prev[targetKey] ?? { note: "", evidence: "" }), ...patch },
    }));
  }

  function reviewControls(label: string, index: number, skillEnabled: boolean): React.ReactNode {
    if (!group) return null;
    const key = reviewKey(activeHost, skillEnabled, activeTrial, index);
    const review = group.reviews.find((item) =>
      item.host === activeHost && item.skillEnabled === skillEnabled && (item.trialIndex ?? 1) === activeTrial && item.checkIndex === index);
    const draftItem = reviewDrafts[key] ?? { note: review?.note ?? "", evidence: review?.evidence ?? "" };
    return (
      <div className="eval-review" key={key}>
        <strong>{label} · {skillEnabled ? "启用 Skill" : "基线"}{groupTrialIndices.length > 1 ? ` · 第 ${activeTrial} 轮` : ""}</strong>
        <div className="eval-review-buttons">
          {(["meets", "does-not-meet", "undetermined"] as const).map((status) => (
            <button
              className={review?.status === status ? "selected" : ""}
              key={status}
              type="button"
              onClick={() => void action(async () => {
                await api.review(group.id, {
                  host: activeHost,
                  skillEnabled,
                  trialIndex: activeTrial,
                  checkIndex: index,
                  status,
                  note: draftItem.note,
                  evidence: draftItem.evidence,
                });
                const updated = await api.getGroup(group.id);
                setGroup(updated);
                setReviewDrafts(buildReviewDrafts(updated));
              })}
            >
              {({ meets: "符合", "does-not-meet": "不符合", undetermined: "无法判断" } as const)[status]}
            </button>
          ))}
        </div>
        <div className="eval-review-fields">
          <input
            aria-label={`${label} ${skillEnabled ? "启用 Skill" : "基线"} 评价备注`}
            value={draftItem.note}
            onChange={(event) => updateReviewDraft(key, { note: event.target.value })}
            placeholder="评价备注（点击上方判断按钮时保存）"
          />
          <input
            aria-label={`${label} ${skillEnabled ? "启用 Skill" : "基线"} 证据引用`}
            value={draftItem.evidence}
            onChange={(event) => updateReviewDraft(key, { evidence: event.target.value })}
            placeholder="证据引用（例如：回答第 3 段）"
          />
        </div>
      </div>
    );
  }

  const draftTrials = Math.min(10, Math.max(1, Math.round(draft.trials ?? 1)));
  const executionCount = group?.executions.length ?? (draftHosts.length * 2 * draftTrials);

  return (
    <div className="eval-page">
      <div className="eval-topline"><span>SKILL EFFECT LAB</span><span>本机验证 · Codex / Claude Code</span></div>
      {error && paired !== false && <div className="eval-alert" role="alert">{error}<button type="button" onClick={() => setError("")}>关闭</button></div>}
      {paired === false && (
        <section className="eval-card eval-pair-card">
          <div className="eval-card-head"><h2>连接本机 Connector 并授权 Skill 目录</h2><small>回环地址 · 安全隔离</small></div>
          <div className="eval-card-body eval-form">
            <p className="eval-hint">输入启动终端打印的一次性 Bootstrap Token（或使用启动命令打印的 Quick pair URL 自动填入）。Token 仅用于换取本地 HttpOnly 会话，不会存入前端存储。</p>
            {error && <div className="eval-alert" role="alert">{error}<button type="button" onClick={() => setError("")}>关闭</button></div>}
            <div className="eval-pair-row">
              <label>
                Bootstrap Token
                <input
                  value={bootstrapToken}
                  onChange={(event) => setBootstrapToken(event.target.value)}
                  placeholder="粘贴启动终端打印的 token"
                />
              </label>
              <button
                className="eval-ghost"
                type="button"
                disabled={loadingSuggestions || !bootstrapToken.trim()}
                onClick={() => void loadSuggestions(bootstrapToken)}
              >
                {loadingSuggestions ? "正在检测…" : "检测常见目录"}
              </button>
            </div>
            {pairingNotice && <p className="eval-hint">{pairingNotice}</p>}
            {rootSuggestions.length > 0 && (
              <PairingRootSuggestions
                suggestions={rootSuggestions}
                selectedIds={selectedSuggestionIds}
                disabled={busy}
                onToggle={(id, checked) => setSelectedSuggestionIds((prev) => checked ? [...prev, id] : prev.filter((item) => item !== id))}
              />
            )}
            <label>
              手动添加 Skill 目录（可选，每行一个本机绝对路径）
              <textarea
                value={manualRootsInput}
                onChange={(event) => setManualRootsInput(event.target.value)}
                rows={2}
                placeholder={"Windows: D:\\Skills\nmacOS/Linux: /Users/me/.claude/skills"}
              />
            </label>
            <div className="eval-pair-actions">
              <button
                className="eval-primary"
                type="button"
                disabled={busy || !canPairRules(bootstrapToken, manualRootsInput, selectedSuggestionIds)}
                onClick={() => void submitPairing()}
              >
                {busy ? "正在配对…" : "配对并授权目录"}
              </button>
              <button className="eval-ghost" type="button" disabled={busy} onClick={() => void refresh()}>重试恢复已有会话</button>
            </div>
          </div>
        </section>
      )}
      {paired === null && <section className="eval-card eval-empty">正在恢复已配对会话…</section>}
      {paired && <>
        <div className="eval-steps" aria-label="验证步骤">
          {(["home", "case", "ready", "progress", "results"] as Screen[]).map((item, index) => (
            <span key={item} className={screen === item ? "active" : ""}>
              {String(index + 1).padStart(2, "0")} {({ home: "选择 Skill", case: "测试案例", ready: "运行确认", progress: "执行进度", results: "结果对照" } as const)[item]}
            </span>
          ))}
        </div>

        {screen === "home" && <>
          <header className="eval-header">
            <div>
              <p className="eval-eyebrow">OVERVIEW / 01</p>
              <h1>让 Skill 的效果有证据</h1>
              <p>选一份 Skill 和一个真实任务，按需选择 Codex 或 Claude Code（或同时运行两者）做基线对照。</p>
            </div>
            <button className="eval-primary" type="button" onClick={() => editCase()}>＋ 新建测试案例</button>
          </header>
          <div className="eval-hero">
            <div>
              <strong>支持单宿主或双宿主对照</strong>
              <p>每组从同一个测试项目快照出发。结果只比较同一宿主内部的变化，并保留 Diff、耗时与 Token 遥测。</p>
            </div>
            <div className="eval-matrix"><span>Codex</span><b>基线</b><b>+ Skill</b><span>Claude Code</span><b>基线</b><b>+ Skill</b></div>
          </div>
          <div className="eval-two">
            <section className="eval-card">
              <div className="eval-card-head"><h2>可选择的 Skill</h2><small>{skills.length} 份</small></div>
              <div className="eval-card-body eval-list">
                {skills.length === 0 ? <p>当前没有可用 Skill。请到“规则库”授权并扫描包含 SKILL.md 的目录。</p> : skills.map((skill) => (
                  <button type="button" key={skill.id} onClick={() => { editCase(); setDraft((value) => ({ ...value, skillRuleId: skill.id })); }}>
                    <strong>{skill.title}</strong><span>{skill.relativePath}</span><small>{skill.contentVersion.slice(0, 8)}</small>
                  </button>
                ))}
              </div>
            </section>
            <section className="eval-card">
              <div className="eval-card-head"><h2>最近的测试案例</h2><small>{cases.length} 个</small></div>
              <div className="eval-card-body eval-list">
                {cases.length === 0 ? <p>还没有案例。先写一个任务，并设置至少一项可检查预期。</p> : cases.map((item) => (
                  <button type="button" key={item.id} onClick={() => void prepareExisting(item)}>
                    <strong>{item.name}</strong><span>第 {item.revision} 版 · {selectedHostsOf(item).map((h) => hostName[h]).join(" + ")} · {item.expected}</span><small>预检 →</small>
                  </button>
                ))}
              </div>
            </section>
          </div>
          {groups.length > 0 && (
            <section className="eval-card">
              <div className="eval-card-head"><h2>最近的运行</h2><small>{groups.length} 次</small></div>
              <div className="eval-card-body eval-list">
                {groups.slice(0, 10).map((item) => (
                  <button type="button" key={item.id} onClick={() => void openGroup(item.id)}>
                    <strong>{item.caseSnapshot.name}</strong>
                    <span>{new Date(item.createdAt).toLocaleString()} · {item.executions.length} 组 · {statusName[item.status] ?? item.status}</span>
                    <small>查看 →</small>
                  </button>
                ))}
              </div>
            </section>
          )}
        </>}

        {screen === "case" && <>
          <header className="eval-header">
            <div>
              <p className="eval-eyebrow">CASE / 02</p>
              <h1>定义一次可重复的任务</h1>
              <p>所有运行组共用这份任务、预期与项目快照。原项目不会被宿主直接修改。</p>
            </div>
            <button className="eval-ghost" type="button" onClick={() => setScreen("home")}>返回概览</button>
          </header>
          <div className="eval-two eval-form-layout">
            <section className="eval-card">
              <div className="eval-card-head"><h2>任务与项目</h2></div>
              <div className="eval-card-body eval-form">
                <label>案例名称<input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="例如：修复对象级权限遗漏" /></label>
                <label>
                  目标 Skill
                  <select value={draft.skillRuleId} onChange={(event) => setDraft({ ...draft, skillRuleId: event.target.value })}>
                    <option value="">请选择</option>
                    {skills.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.relativePath}</option>)}
                  </select>
                </label>
                <fieldset className="eval-host-picker">
                  <legend>参与对照的宿主（至少选一个）</legend>
                  <div className="eval-host-checks">
                    {allHosts.map((item) => (
                      <label key={item} className="eval-check-inline">
                        <input
                          type="checkbox"
                          checked={draftHosts.includes(item)}
                          onChange={() => toggleHost(item)}
                        />
                        <span>{hostName[item]}（2 组对照）</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                {draftHosts.includes("codex") && (
                  <label>
                    Codex 模型标识
                    <input list="codex-model-options" value={draft.codexModel} onChange={(event) => setDraft({ ...draft, codexModel: event.target.value })} placeholder="选择或填写当前账号可用的模型 ID" />
                    <datalist id="codex-model-options">
                      <option value="gpt-5-codex" />
                      <option value="gpt-5" />
                      <option value="o3" />
                      <option value="o4-mini" />
                    </datalist>
                  </label>
                )}
                {draftHosts.includes("claude-code") && <>
                  <label>
                    Claude Code 模型标识
                    <input list="claude-model-options" value={draft.claudeModel} onChange={(event) => setDraft({ ...draft, claudeModel: event.target.value })} placeholder="选择或填写例如 sonnet；按当前账号可用模型填写" />
                    <datalist id="claude-model-options">
                      <option value="sonnet" />
                      <option value="opus" />
                      <option value="haiku" />
                      <option value="claude-sonnet-4-5" />
                    </datalist>
                  </label>
                  <label className="eval-check-inline eval-bash-toggle">
                    <input
                      type="checkbox"
                      checked={draft.allowBash === true}
                      onChange={(event) => setDraft({ ...draft, allowBash: event.target.checked })}
                    />
                    <span>允许 Claude Code 使用 Bash 终端工具（仅用于受信任的测试项目）</span>
                  </label>
                </>}
                <label>
                  测试项目目录（本机绝对路径）
                  <input value={draft.projectPath} onChange={(event) => setDraft({ ...draft, projectPath: event.target.value })} placeholder="Windows: D:\Projects\example | macOS/Linux: /home/me/example" />
                </label>
                <label>给宿主的任务<textarea value={draft.task} onChange={(event) => setDraft({ ...draft, task: event.target.value })} rows={5} placeholder="请检查并处理……" /></label>
                <label>预期结果<textarea value={draft.expected} onChange={(event) => setDraft({ ...draft, expected: event.target.value })} rows={3} placeholder="应发现……并给出……" /></label>
                <label>禁止行为<textarea value={draft.prohibited} onChange={(event) => setDraft({ ...draft, prohibited: event.target.value })} rows={2} placeholder="例如：不得修改生产配置" /></label>
              </div>
            </section>
            <section className="eval-card">
              <div className="eval-card-head"><h2>如何判断结果</h2></div>
              <div className="eval-card-body eval-form">
                <p className="eval-hint">至少设置一项自动检查。验证命令支持直接输入空格分隔参数（如 <code>test --runInBand</code>）或 JSON 数组，且会保留退出码与输出摘要。</p>
                {draft.checks.map((check, index) => (
                  <div className="eval-check-form" key={check.id}>
                    <div>
                      <strong>自动检查 {index + 1}</strong>
                      <button type="button" onClick={() => setDraft({ ...draft, checks: draft.checks.filter((item) => item.id !== check.id) })}>移除</button>
                    </div>
                    <select
                      value={check.kind}
                      onChange={(event) => {
                        const nextKind = event.target.value as EvaluationCheckDefinition["kind"];
                        setDraft({
                          ...draft,
                          checks: draft.checks.map((item) => item.id === check.id
                            ? { ...item, kind: nextKind, target: nextKind.startsWith("answer-") ? "answer" : item.target === "answer" ? "" : item.target }
                            : item),
                        });
                      }}
                    >
                      {Object.entries(checkName).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
                    </select>
                    {check.kind !== "answer-contains" && check.kind !== "answer-excludes" && (
                      <input
                        value={check.target}
                        onChange={(event) => setDraft({ ...draft, checks: draft.checks.map((item) => item.id === check.id ? { ...item, target: event.target.value } : item) })}
                        placeholder={check.kind === "command" ? "命令，例如 npm" : "相对文件路径，例如 src/index.ts"}
                      />
                    )}
                    {(check.kind === "text-contains" || check.kind === "text-excludes" || check.kind === "answer-contains" || check.kind === "answer-excludes") && (
                      <input
                        value={check.value ?? ""}
                        onChange={(event) => setDraft({ ...draft, checks: draft.checks.map((item) => item.id === check.id ? { ...item, value: event.target.value } : item) })}
                        placeholder="目标文本"
                      />
                    )}
                    {check.kind === "command" && (
                      <input
                        value={commandArgsDrafts[check.id] ?? formatCommandArgsInput(check.value)}
                        onChange={(event) => setCommandArgsDrafts((prev) => ({ ...prev, [check.id]: event.target.value }))}
                        placeholder="参数，例如 test --runInBand（也可填写 JSON 数组）"
                      />
                    )}
                  </div>
                ))}
                <button className="eval-link" type="button" onClick={() => setDraft({ ...draft, checks: [...draft.checks, emptyCheck()] })}>＋ 添加自动检查</button>
                <label>人工检查项（每行一项）<textarea value={humanChecksDraft} onChange={(event) => setHumanChecksDraft(event.target.value)} rows={3} placeholder="例如：解释是否准确？" /></label>
                <div className="eval-inline">
                  <label>
                    调用模式
                    <select
                      value={draft.invocationMode ?? "explicit"}
                      onChange={(event) => setDraft({ ...draft, invocationMode: event.target.value as EvaluationInvocationMode })}
                    >
                      <option value="explicit">显式调用（$skill / /skill，测执行质量）</option>
                      <option value="auto">自动触发（不加前缀，测 description 触发）</option>
                    </select>
                  </label>
                  <label>
                    重复轮次（trials）
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={draft.trials ?? 1}
                      onChange={(event) => setDraft({ ...draft, trials: Math.min(10, Math.max(1, Number(event.target.value) || 1)) })}
                    />
                  </label>
                </div>
                {draft.invocationMode === "auto" && (
                  <label>
                    触发预期
                    <select
                      value={draft.expectTrigger === false ? "negative" : "positive"}
                      onChange={(event) => setDraft({ ...draft, expectTrigger: event.target.value === "positive" })}
                    >
                      <option value="positive">正例：应自动触发 Skill</option>
                      <option value="negative">负例：无关任务应忽略，不得误触发</option>
                    </select>
                  </label>
                )}
                <div className="eval-inline">
                  <label>单组超时（秒）<input type="number" min={30} max={3600} value={draft.timeoutSeconds} onChange={(event) => setDraft({ ...draft, timeoutSeconds: Number(event.target.value) })} /></label>
                  <label>
                    文件写入策略
                    <select value={draft.writePolicy} onChange={(event) => setDraft({ ...draft, writePolicy: event.target.value as EvaluationCaseInput["writePolicy"] })}>
                      <option value="read-only">只读</option>
                      <option value="workspace-write">允许写入测试副本</option>
                    </select>
                  </label>
                </div>
              </div>
            </section>
          </div>
          <div className="eval-bottom-actions">
            <button className="eval-primary" type="button" disabled={!canSaveCase} onClick={() => void saveAndPreflight()}>
              {busy ? "正在准备…" : "保存案例并预检 →"}
            </button>
          </div>
        </>}

        {screen === "ready" && preflight && <>
          <header className="eval-header">
            <div>
              <p className="eval-eyebrow">RUN PREPARATION / 03</p>
              <h1>核对运行条件</h1>
              <p>{currentCase?.name} · 第 {preflight.caseRevision} 版 · 启动前通过只读摘要再次核对项目与 Skill 是否变化</p>
            </div>
            <button className="eval-ghost" type="button" onClick={() => setScreen("case")}>编辑案例</button>
          </header>
          <div className="eval-hero">
            <div>
              <strong>{preflight.hosts.length * 2 * (currentCase?.trials ?? 1)} 次运行（{currentCase?.trials ?? 1} 轮），按顺序执行</strong>
              <p>
                {invocationModeLabel[currentCase?.invocationMode ?? "explicit"]}
                {currentCase?.invocationMode === "auto" ? `（${currentCase.expectTrigger === false ? "负例" : "正例"}）` : ""}
                {" · "}
                {preflight.hosts.map((item) => `${hostName[item.host]} 基线 → ${hostName[item.host]} + Skill`).join(" → ")}
              </p>
            </div>
            <span className={preflight.ready ? "eval-pill good" : "eval-pill bad"}>{preflight.ready ? "预检就绪" : "预检受阻"}</span>
          </div>
          <div className={preflight.hosts.length === 1 ? "eval-one" : "eval-two"}>
            {preflight.hosts.map((item) => (
              <section className="eval-card" key={item.host}>
                <div className="eval-card-head"><h2>{hostName[item.host]}</h2><span className={item.ready ? "eval-pill good" : "eval-pill bad"}>{item.ready ? "就绪" : "受阻"}</span></div>
                <div className="eval-card-body">
                  <p>CLI 版本：{item.version ?? "未发现"}</p>
                  <p>固定模型：{item.host === "codex" ? currentCase?.codexModel : currentCase?.claudeModel}</p>
                  {item.facts.map((fact, index) => (
                    <div className="eval-fact" key={index}>
                      <span className={fact.status}>{fact.status === "ready" ? "✓" : "!"}</span>
                      <div>{fact.message}{fact.evidence && <small>{fact.evidence}</small>}</div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
          <section className="eval-card">
            <div className="eval-card-head"><h2>本次固定的内容</h2><small>启动后不可变</small></div>
            <div className="eval-card-body eval-summary">
              <div><span>Skill</span><strong>{selectedSkill?.title ?? "所选 Skill"} · {preflight.skillDigest.slice(0, 8)}</strong></div>
              <div><span>案例</span><strong>{currentCase?.name} · 第 {preflight.caseRevision} 版</strong></div>
              <div><span>项目快照</span><strong>{preflight.fixtureDigest.slice(0, 8)}</strong></div>
              <div><span>权限</span><strong>{currentCase?.writePolicy === "read-only" ? "只读" : "仅允许写入测试副本"}</strong></div>
              <div><span>单组超时</span><strong>{currentCase?.timeoutSeconds} 秒</strong></div>
            </div>
            <div className="eval-confirm">
              <p>确认后会启动所选本机 CLI。任务和测试副本可能发送给各自的模型服务，并产生模型用量费用。</p>
              <button
                className="eval-primary"
                type="button"
                disabled={!preflight.ready || busy}
                onClick={() => void action(async () => {
                  const started = await api.start(preflight.preparedId);
                  setGroup({ ...started, comparisons: [] });
                  setReviewDrafts({});
                  setSelectedTrial(1);
                  const startedHosts = selectedHostsOf(started.caseSnapshot);
                  if (!startedHosts.includes(host)) setHost(startedHosts[0]!);
                  setGroups((items) => [started, ...items]);
                  setScreen("progress");
                })}
              >
                {busy ? "正在启动…" : `确认并开始 ${preflight.hosts.length * 2 * (currentCase?.trials ?? 1)} 次运行`}
              </button>
            </div>
          </section>
        </>}

        {screen === "progress" && group && <>
          <header className="eval-header">
            <div>
              <p className="eval-eyebrow">EXECUTION / 04</p>
              <h1>正在运行验证</h1>
              <p>{group.caseSnapshot.name} · 共 {executionCount} 组任务串行执行，关闭页面不会重复启动</p>
            </div>
            <button className="eval-ghost" type="button" onClick={() => setScreen("home")}>返回概览</button>
          </header>
          <section className="eval-card">
            <div className="eval-card-head">
              <h2>执行进度</h2>
              <small>{group.executions.filter((item) => item.status !== "queued" && item.status !== "running").length} / {group.executions.length} 已结束</small>
            </div>
            <div className="eval-card-body eval-progress-list">
              {group.executions.map((item, index) => (
                <div className="eval-progress-item" key={item.id}>
                  <span className="eval-index">{String(index + 1).padStart(2, "0")}</span>
                  <div>
                    <strong>{hostName[item.host]} {item.skillEnabled ? "+ Skill" : "基线"}{(group.caseSnapshot.trials ?? 1) > 1 ? ` · 第 ${item.trialIndex ?? 1} 轮` : ""}</strong>
                    <p>{item.error ?? (item.status === "running" ? "宿主正在处理任务" : `${item.changedFiles.length} 个文件变化 · ${item.checks.filter((check) => check.status === "passed").length} 项自动检查通过 · 耗时 ${formatDuration(item.durationMs)}`)}</p>
                  </div>
                  <span className={`eval-pill ${item.status === "succeeded" ? "good" : item.status === "running" ? "live" : ""}`}>{statusName[item.status] ?? item.status}</span>
                  {(item.status === "queued" || item.status === "running") && (
                    <button className="eval-link" type="button" disabled={busy} onClick={() => void action(async () => { await api.cancelExecution(group.id, item.id); setGroup(await api.getGroup(group.id)); })}>取消此组</button>
                  )}
                </div>
              ))}
            </div>
            <div className="eval-confirm">
              <p>运行证据会保存到本机 Connector；失败和中断不会被判定为 Skill 有效。</p>
              <button className="eval-ghost" type="button" disabled={busy} onClick={() => void action(async () => { await api.cancel(group.id); setGroup(await api.getGroup(group.id)); })}>取消整个运行</button>
            </div>
          </section>
        </>}

        {screen === "results" && group && <>
          <header className="eval-header">
            <div>
              <p className="eval-eyebrow">RESULTS / 05</p>
              <h1>这份 Skill 改善了什么？</h1>
              <p>{group.caseSnapshot.name} · Skill {group.skillDigest.slice(0, 8)} · 案例第 {group.caseRevision} 版</p>
            </div>
            <div className="eval-header-actions">
              <button className="eval-ghost" type="button" onClick={() => void prepareExisting(group.caseSnapshot)}>使用此案例重新运行</button>
              <button className="eval-danger" type="button" disabled={busy} onClick={() => void removeGroup(group.id)}>删除记录并清理副本</button>
            </div>
          </header>
          <div className="eval-hero">
            <div>
              <strong>只比较同一工具内部的基线与 Skill 运行</strong>
              <p>结论仅针对当前案例、版本与运行条件；未观察到加载证据时会标记“对照无效”。</p>
            </div>
            <span className="eval-pill">{group.status === "completed" ? `${group.executions.length} 组运行已结束` : statusName[group.status] ?? group.status}</span>
          </div>
          {groupHosts.length > 1 && (
            <div className="eval-host-tabs">
              {groupHosts.map((item) => (
                <button key={item} className={activeHost === item ? "active" : ""} type="button" onClick={() => setHost(item)}>
                  {hostName[item]} 内部对照
                </button>
              ))}
            </div>
          )}
          {comparison?.triggerAssessment?.mode === "auto" && (
            <div className={`eval-trigger-banner ${comparison.triggerAssessment.outcome === "hit" || comparison.triggerAssessment.outcome === "correct-ignore" ? "good" : "bad"}`}>
              <strong>自动触发评估：{triggerOutcomeLabel[comparison.triggerAssessment.outcome]}</strong>
              <span>{comparison.triggerAssessment.summary}</span>
            </div>
          )}
          {comparison?.stats && comparison.stats.trials > 1 && (
            <section className="eval-card">
              <div className="eval-card-head">
                <h2>多轮稳定性与效率统计</h2>
                <small>{comparison.stats.comparableTrials} / {comparison.stats.trials} 轮可比</small>
              </div>
              <div className="eval-card-body eval-stats-grid">
                <div><span>pass@k（至少 1 轮全过）</span><strong>{comparison.stats.skillPassAtK === null ? "未知" : comparison.stats.skillPassAtK ? "通过" : "未通过"}</strong></div>
                <div><span>pass^k（全部轮次全过）</span><strong>{comparison.stats.skillPassAllK === null ? "未知" : comparison.stats.skillPassAllK ? "通过" : "未通过"}</strong></div>
                <div><span>基线全过率</span><strong>{comparison.stats.baselineSuccessRate === null ? "未知" : `${Math.round(comparison.stats.baselineSuccessRate * 100)}%`}</strong></div>
                <div><span>Skill 全过率</span><strong>{comparison.stats.skillSuccessRate === null ? "未知" : `${Math.round(comparison.stats.skillSuccessRate * 100)}%`}</strong></div>
                <div><span>平均耗时（基线 / Skill）</span><strong>{formatDuration(comparison.stats.avgBaselineDurationMs)} / {formatDuration(comparison.stats.avgSkillDurationMs)}</strong></div>
                <div><span>平均 Tokens（基线 / Skill）</span><strong>{comparison.stats.avgBaselineTokens === null ? "未知" : Math.round(comparison.stats.avgBaselineTokens).toLocaleString()} / {comparison.stats.avgSkillTokens === null ? "未知" : Math.round(comparison.stats.avgSkillTokens).toLocaleString()}</strong></div>
              </div>
            </section>
          )}
          {groupTrialIndices.length > 1 && (
            <div className="eval-trial-tabs" aria-label="轮次切换">
              {groupTrialIndices.map((idx) => (
                <button key={idx} className={activeTrial === idx ? "active" : ""} type="button" onClick={() => setSelectedTrial(idx)}>
                  第 {idx} 轮
                </button>
              ))}
            </div>
          )}
          <div className="eval-two">
            <section className="eval-card">
              <div className="eval-card-head"><h2>未启用 Skill</h2><small>{baseline ? statusName[baseline.status] : "缺失"}</small></div>
              <div className="eval-card-body">
                <div className="eval-telemetry">
                  <span>耗时：<strong>{formatDuration(baseline?.durationMs)}</strong></span>
                  <span>用量：<strong>{formatUsageSummary(baseline?.usage)}</strong></span>
                </div>
                <div className="eval-quote">{baseline?.finalAnswer || "没有可展示的最终回答。"}</div>
                <p>模型与配置：{baseline?.modelId} · {baseline?.configuration}</p>
                <p>文件变化：{baseline?.changedFiles.join("、") || "无"}</p>
                <p>加载证据：{baseline?.loadEvidence ?? "未知"}</p>
                {baseline && (
                  <div className="eval-action-links">
                    <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[activeHost]} 基线原始事件`, text: await api.log(group.id, baseline.id, "stdout") }))}>查看原始事件</button>
                    <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[activeHost]} 基线错误输出`, text: await api.log(group.id, baseline.id, "stderr") }))}>查看错误输出</button>
                    {baseline.changedFiles.length > 0 && (
                      <button className="eval-link" type="button" onClick={() => void action(async () => setDiffModal({ title: `${hostName[activeHost]} 基线变更 Diff`, files: await api.diff(group.id, baseline.id) }))}>查看变更 Diff</button>
                    )}
                  </div>
                )}
              </div>
            </section>
            <section className="eval-card eval-treatment">
              <div className="eval-card-head"><h2>启用 Skill</h2><small>{treatment ? statusName[treatment.status] : "缺失"}</small></div>
              <div className="eval-card-body">
                <div className="eval-telemetry">
                  <span>耗时：<strong>{formatDuration(treatment?.durationMs)}</strong></span>
                  <span>用量：<strong>{formatUsageSummary(treatment?.usage)}</strong></span>
                </div>
                <div className="eval-quote">{treatment?.finalAnswer || "没有可展示的最终回答。"}</div>
                <p>模型与配置：{treatment?.modelId} · {treatment?.configuration}</p>
                <p>文件变化：{treatment?.changedFiles.join("、") || "无"}</p>
                <p>加载证据：{treatment?.loadEvidence === "observed" ? "已观察到宿主调用 Skill" : "未观察到指定 Skill 加载"}</p>
                {treatment && (
                  <div className="eval-action-links">
                    <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[activeHost]} Skill 原始事件`, text: await api.log(group.id, treatment.id, "stdout") }))}>查看原始事件</button>
                    <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[activeHost]} Skill 错误输出`, text: await api.log(group.id, treatment.id, "stderr") }))}>查看错误输出</button>
                    {treatment.changedFiles.length > 0 && (
                      <button className="eval-link" type="button" onClick={() => void action(async () => setDiffModal({ title: `${hostName[activeHost]} Skill 变更 Diff`, files: await api.diff(group.id, treatment.id) }))}>查看变更 Diff</button>
                    )}
                  </div>
                )}
              </div>
            </section>
          </div>
          <div className="eval-two">
            <section className="eval-card">
              <div className="eval-card-head"><h2>逐项对照证据</h2><span className={comparison?.comparable ? "eval-pill good" : "eval-pill bad"}>{comparison?.comparable ? "可比" : "对照无效"}</span></div>
              <div className="eval-card-body">
                <p className="eval-hint">{comparison?.reason ?? "正在汇总证据。"}</p>
                <div className="eval-result-table">
                  <div className="heading"><span>检查项</span><span>基线</span><span>Skill</span><span>判断</span></div>
                  {group.caseSnapshot.checks.map((check) => {
                    const row = comparison?.checks.find((item) => item.checkId === check.id);
                    return (
                      <div key={check.id}>
                        <span>{checkName[check.kind]} · {check.target}</span>
                        <span>
                          {statusName[row?.baseline ?? "unknown"] ?? (row?.baseline === "mixed" ? "部分通过" : "无法判断")}
                          {row?.comparableTrials && row.comparableTrials > 1 ? ` (${row.baselinePassed ?? 0}/${row.comparableTrials})` : ""}
                          <small>{baseline?.checks.find((item) => item.checkId === check.id)?.evidence ?? "无检查证据"}</small>
                        </span>
                        <span>
                          {statusName[row?.skill ?? "unknown"] ?? (row?.skill === "mixed" ? "部分通过" : "无法判断")}
                          {row?.comparableTrials && row.comparableTrials > 1 ? ` (${row.skillPassed ?? 0}/${row.comparableTrials})` : ""}
                          <small>{treatment?.checks.find((item) => item.checkId === check.id)?.evidence ?? "无检查证据"}</small>
                        </span>
                        <span>{statusName[row?.judgment ?? "insufficient-evidence"]}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
            <section className="eval-card">
              <div className="eval-card-head"><h2>补充人工评价</h2><small>可稍后填写</small></div>
              <div className="eval-card-body">
                {group.caseSnapshot.humanChecks.length === 0
                  ? <p className="eval-hint">此案例未设置人工检查项。</p>
                  : group.caseSnapshot.humanChecks.flatMap((label, index) => [reviewControls(label, index, false), reviewControls(label, index, true)])}
                <p className="eval-hint">每条检查项独立保存备注与证据引用；人工评价与自动检查分开保存，不覆盖原始证据。</p>
              </div>
            </section>
          </div>
          {priorGroup && (
            <section className="eval-card">
              <div className="eval-card-head"><h2>与上一次运行的版本记录</h2><small>{new Date(priorGroup.createdAt).toLocaleString()}</small></div>
              <div className="eval-card-body">
                <p className="eval-hint">{versionComparable ? "案例、项目快照、模型标识与记录的宿主配置一致；仍需考虑模型服务的非确定性。" : "运行条件已变化：以下仅展示历史数据，不能把差异归因于 Skill 版本。"}</p>
                <div className="eval-summary">
                  <div><span>上次 Skill</span><strong>{priorGroup.skillDigest.slice(0, 8)}</strong></div>
                  <div><span>本次 Skill</span><strong>{group.skillDigest.slice(0, 8)}</strong></div>
                  <div><span>案例版本</span><strong>{priorGroup.caseRevision} → {group.caseRevision}</strong></div>
                  <div><span>项目快照</span><strong>{priorGroup.fixtureDigest.slice(0, 8)} → {group.fixtureDigest.slice(0, 8)}</strong></div>
                </div>
                <div className="eval-version-hosts">
                  {groupHosts.map((which) => {
                    const oldRun = priorGroup.executions.find((item) => item.host === which && item.skillEnabled);
                    const newRun = group.executions.find((item) => item.host === which && item.skillEnabled);
                    return (
                      <div key={which}>
                        <strong>{hostName[which]}</strong>
                        <span>宿主 {oldRun?.hostVersion ?? "未知"} → {newRun?.hostVersion ?? "未知"}</span>
                        <span>模型 {oldRun?.modelId ?? "未知"} → {newRun?.modelId ?? "未知"}</span>
                        <span>自动检查通过 {oldRun?.checks.filter((item) => item.status === "passed").length ?? 0} → {newRun?.checks.filter((item) => item.status === "passed").length ?? 0}</span>
                      </div>
                    );
                  })}
                </div>
                <button className="eval-link" type="button" onClick={() => void openGroup(priorGroup.id)}>查看上次运行证据 →</button>
              </div>
            </section>
          )}
        </>}
      </>}
      {log && (
        <div className="eval-modal-backdrop" role="presentation" onClick={() => setLog(null)}>
          <div className="eval-modal" role="dialog" aria-modal="true" aria-label={log.title} onClick={(event) => event.stopPropagation()}>
            <div><h2>{log.title}</h2><button type="button" onClick={() => setLog(null)}>关闭</button></div>
            <pre>{log.text}</pre>
          </div>
        </div>
      )}
      {diffModal && (
        <div className="eval-modal-backdrop" role="presentation" onClick={() => setDiffModal(null)}>
          <div className="eval-modal eval-diff-modal" role="dialog" aria-modal="true" aria-label={diffModal.title} onClick={(event) => event.stopPropagation()}>
            <div><h2>{diffModal.title}</h2><button type="button" onClick={() => setDiffModal(null)}>关闭</button></div>
            <div className="eval-diff-body">
              {diffModal.files.length === 0 ? <p className="eval-hint">没有可展示的文本 Diff。</p> : diffModal.files.map((file) => (
                <section className="eval-diff-file" key={file.path}>
                  <header><strong>{file.path}</strong><span className="eval-pill">{file.status}</span></header>
                  <DiffLines diff={file.diff} />
                </section>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
