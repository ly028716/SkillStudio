import React, { useEffect, useMemo, useState } from "react";
import type { EvaluationCaseInput, EvaluationCaseRevision, EvaluationCheckDefinition, EvaluationHost, EvaluationPreflight, EvaluationRunGroup, RuleSummary } from "@skillstudio/contracts";
import type { ConnectorSessionClient } from "../../api/client.js";
import { createEvaluationClient, type EvaluationGroupDetail } from "../../api/evaluation.js";
import "./evaluation.css";

type Screen = "home" | "case" | "ready" | "progress" | "results";
const hostName: Record<EvaluationHost, string> = { codex: "Codex", "claude-code": "Claude Code" };
const checkName: Record<EvaluationCheckDefinition["kind"], string> = {
  "file-exists": "文件存在", "file-unchanged": "文件未改变", "text-contains": "文件包含文本", "text-excludes": "文件不含文本", "answer-contains": "回答包含文本", "answer-excludes": "回答不含文本", command: "验证命令",
};
const statusName: Record<string, string> = {
  queued: "等待中", running: "运行中", succeeded: "已完成", failed: "运行失败", "timed-out": "已超时", canceled: "已取消", interrupted: "已中断", blocked: "受阻",
  passed: "通过", unknown: "无法判断", improved: "本案例有改善证据", regressed: "本案例出现退步",
  "no-improvement": "本案例未观察到改善", "insufficient-evidence": "证据不足", "invalid-comparison": "对照无效",
};
const emptyCheck = (): EvaluationCheckDefinition => ({ id: crypto.randomUUID(), kind: "file-exists", target: "" });
const emptyCase = (): EvaluationCaseInput => ({ name: "", skillRuleId: "", codexModel: "", claudeModel: "", projectPath: "", task: "", expected: "", prohibited: "",
  checks: [emptyCheck()], humanChecks: [], timeoutSeconds: 300, writePolicy: "read-only" });

export function EvaluationPage({ rulesApi, connectorBaseUrl }: { rulesApi: ConnectorSessionClient; connectorBaseUrl: string }) {
  const api = useMemo(() => createEvaluationClient(fetch, connectorBaseUrl), [connectorBaseUrl]);
  const [screen, setScreen] = useState<Screen>("home");
  const [skills, setSkills] = useState<RuleSummary[]>([]);
  const [cases, setCases] = useState<EvaluationCaseRevision[]>([]);
  const [groups, setGroups] = useState<EvaluationRunGroup[]>([]);
  const [draft, setDraft] = useState<EvaluationCaseInput>(emptyCase);
  const [humanChecksDraft, setHumanChecksDraft] = useState("");
  const [currentCase, setCurrentCase] = useState<EvaluationCaseRevision | null>(null);
  const [preflight, setPreflight] = useState<EvaluationPreflight | null>(null);
  const [group, setGroup] = useState<EvaluationGroupDetail | null>(null);
  const [host, setHost] = useState<EvaluationHost>("codex");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [paired, setPaired] = useState<boolean | null>(null);
  const [log, setLog] = useState<{ title: string; text: string } | null>(null);
  const [reviewNote, setReviewNote] = useState("");
  const [reviewEvidence, setReviewEvidence] = useState("");

  async function refresh(): Promise<void> {
    try {
      await rulesApi.restoreSession();
      const [found, savedCases, savedGroups] = await Promise.all([rulesApi.getRules({ format: "skill" }), api.listCases(), api.listGroups()]);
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

  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (screen !== "progress" || !group) return;
    let alive = true;
    const timer = setInterval(() => {
      void api.getGroup(group.id).then((next) => {
        if (!alive) return;
        setGroup(next);
        if (next.status !== "running" && next.status !== "queued") {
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

  function editCase(value?: EvaluationCaseRevision): void {
    setDraft(value ? { name: value.name, skillRuleId: value.skillRuleId, codexModel: value.codexModel ?? "", claudeModel: value.claudeModel ?? "", projectPath: value.projectPath, task: value.task,
      expected: value.expected, prohibited: value.prohibited, checks: value.checks, humanChecks: value.humanChecks,
      timeoutSeconds: value.timeoutSeconds, writePolicy: value.writePolicy } : { ...emptyCase(), skillRuleId: skills[0]?.id ?? "" });
    setCurrentCase(value ?? null);
    setHumanChecksDraft(value?.humanChecks.join("\n") ?? "");
    setPreflight(null);
    setScreen("case");
  }

  async function saveAndPreflight(): Promise<void> {
    await action(async () => {
      const saved = await api.saveCase({ ...draft, humanChecks: humanChecksDraft.split("\n").map((item) => item.trim()).filter(Boolean) }, currentCase?.id);
      setCurrentCase(saved);
      setCases(await api.listCases());
      setPreflight(await api.preflight(saved.id));
      setScreen("ready");
    });
  }

  async function prepareExisting(value: EvaluationCaseRevision): Promise<void> {
    await action(async () => { setCurrentCase(value); setPreflight(await api.preflight(value.id)); setScreen("ready"); });
  }

  async function openGroup(id: string): Promise<void> {
    await action(async () => {
      const detail = await api.getGroup(id);
      setGroup(detail);
      setGroups(await api.listGroups());
      setScreen(detail.status === "queued" || detail.status === "running" ? "progress" : "results");
    });
  }

  const selectedSkill = skills.find((item) => item.id === (currentCase?.skillRuleId ?? draft.skillRuleId));
  const comparison = group?.comparisons.find((item) => item.host === host);
  const baseline = group?.executions.find((item) => item.host === host && !item.skillEnabled);
  const treatment = group?.executions.find((item) => item.host === host && item.skillEnabled);
  const priorGroup = group ? groups.filter((item) => item.caseId === group.caseId && item.id !== group.id && item.createdAt < group.createdAt)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] : undefined;
  const versionComparable = !!priorGroup && !!group && priorGroup.caseRevision === group.caseRevision && priorGroup.fixtureDigest === group.fixtureDigest
    && priorGroup.executions.every((item) => group.executions.some((next) => next.host === item.host && next.skillEnabled === item.skillEnabled && next.hostVersion === item.hostVersion && next.modelId === item.modelId && next.configuration === item.configuration))
    && priorGroup.executions.every((item) => item.status === "succeeded") && group.executions.every((item) => item.status === "succeeded")
    && priorGroup.executions.filter((item) => item.skillEnabled).every((item) => item.loadEvidence === "observed")
    && group.executions.filter((item) => item.skillEnabled).every((item) => item.loadEvidence === "observed");

  function reviewControls(label: string, index: number, skillEnabled: boolean): React.ReactNode {
    if (!group) return null;
    const review = group.reviews.find((item) => item.host === host && item.skillEnabled === skillEnabled && item.checkIndex === index);
    return <div className="eval-review" key={`${index}-${skillEnabled}`}><strong>{label} · {skillEnabled ? "启用 Skill" : "基线"}</strong><div>
      {(["meets", "does-not-meet", "undetermined"] as const).map((status) => <button className={review?.status === status ? "selected" : ""} key={status} type="button" onClick={() => void action(async () => {
        await api.review(group.id, { host, skillEnabled, checkIndex: index, status, note: reviewNote, evidence: reviewEvidence });
        setGroup(await api.getGroup(group.id));
      })}>{({ meets: "符合", "does-not-meet": "不符合", undetermined: "无法判断" } as const)[status]}</button>)}
    </div></div>;
  }

  return <div className="eval-page">
    <div className="eval-topline"><span>SKILL EFFECT LAB</span><span>本机验证 · Codex + Claude Code</span></div>
    {error && <div className="eval-alert" role="alert">{error}<button type="button" onClick={() => setError("")}>关闭</button></div>}
    {paired === false && <section className="eval-card eval-empty"><h2>先连接本机 Connector</h2><p>请到“规则库”完成本机配对并授权包含 SKILL.md 的目录，然后返回这里刷新。</p><button type="button" onClick={() => void refresh()}>重新连接</button></section>}
    {paired === null && <section className="eval-card eval-empty">正在读取本机案例与 Skill…</section>}
    {paired && <>
      <div className="eval-steps" aria-label="验证步骤">
        {(["home", "case", "ready", "progress", "results"] as Screen[]).map((item, index) =>
          <span key={item} className={screen === item ? "active" : ""}>{String(index + 1).padStart(2, "0")} {({ home: "选择 Skill", case: "测试案例", ready: "运行确认", progress: "执行进度", results: "结果对照" } as const)[item]}</span>)}
      </div>

      {screen === "home" && <>
        <header className="eval-header"><div><p className="eval-eyebrow">OVERVIEW / 01</p><h1>让 Skill 的效果有证据</h1><p>选一份 Skill 和一个真实任务，分别在 Codex 与 Claude Code 中做基线和启用 Skill 的对照。</p></div><button className="eval-primary" type="button" onClick={() => editCase()}>＋ 新建测试案例</button></header>
        <div className="eval-hero"><div><strong>一次案例，四组运行</strong><p>每组从同一个测试项目快照出发。结果只比较同一宿主内部的变化。</p></div><div className="eval-matrix"><span>Codex</span><b>基线</b><b>+ Skill</b><span>Claude Code</span><b>基线</b><b>+ Skill</b></div></div>
        <div className="eval-two"><section className="eval-card"><div className="eval-card-head"><h2>可选择的 Skill</h2><small>{skills.length} 份</small></div><div className="eval-card-body eval-list">
          {skills.length === 0 ? <p>当前没有可用 Skill。请先在规则库授权并扫描目录。</p> : skills.map((skill) => <button type="button" key={skill.id} onClick={() => { editCase(); setDraft((value) => ({ ...value, skillRuleId: skill.id })); }}><strong>{skill.title}</strong><span>{skill.relativePath}</span><small>{skill.contentVersion.slice(0, 8)}</small></button>)}
        </div></section><section className="eval-card"><div className="eval-card-head"><h2>最近的测试案例</h2><small>{cases.length} 个</small></div><div className="eval-card-body eval-list">
          {cases.length === 0 ? <p>还没有案例。先写一个任务，并设置至少一项可检查预期。</p> : cases.map((item) => <button type="button" key={item.id} onClick={() => void prepareExisting(item)}><strong>{item.name}</strong><span>第 {item.revision} 版 · {item.expected}</span><small>预检 →</small></button>)}
        </div></section></div>
        {groups.length > 0 && <section className="eval-card"><div className="eval-card-head"><h2>最近的运行</h2></div><div className="eval-card-body eval-list">{groups.slice(0, 5).map((item) => <button type="button" key={item.id} onClick={() => void openGroup(item.id)}><strong>{item.caseSnapshot.name}</strong><span>{new Date(item.createdAt).toLocaleString()} · {item.status}</span><small>查看 →</small></button>)}</div></section>}
      </>}

      {screen === "case" && <><header className="eval-header"><div><p className="eval-eyebrow">CASE / 02</p><h1>定义一次可重复的任务</h1><p>四组运行共用这份任务、预期与项目快照。原项目不会被宿主直接修改。</p></div><button className="eval-ghost" type="button" onClick={() => setScreen("home")}>返回概览</button></header>
        <div className="eval-two eval-form-layout"><section className="eval-card"><div className="eval-card-head"><h2>任务与项目</h2></div><div className="eval-card-body eval-form">
          <label>案例名称<input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="例如：修复对象级权限遗漏" /></label>
          <label>目标 Skill<select value={draft.skillRuleId} onChange={(event) => setDraft({ ...draft, skillRuleId: event.target.value })}><option value="">请选择</option>{skills.map((item) => <option key={item.id} value={item.id}>{item.title} · {item.relativePath}</option>)}</select></label>
          <label>Codex 模型标识<input value={draft.codexModel} onChange={(event) => setDraft({ ...draft, codexModel: event.target.value })} placeholder="填写当前账号可用的模型 ID" /></label>
          <label>Claude Code 模型标识<input value={draft.claudeModel} onChange={(event) => setDraft({ ...draft, claudeModel: event.target.value })} placeholder="例如 sonnet；按当前账号可用模型填写" /></label>
          <label>测试项目目录（Windows 绝对路径）<input value={draft.projectPath} onChange={(event) => setDraft({ ...draft, projectPath: event.target.value })} placeholder="D:\\Projects\\example" /></label>
          <label>给宿主的任务<textarea value={draft.task} onChange={(event) => setDraft({ ...draft, task: event.target.value })} rows={5} placeholder="请检查并处理……" /></label>
          <label>预期结果<textarea value={draft.expected} onChange={(event) => setDraft({ ...draft, expected: event.target.value })} rows={3} placeholder="应发现……并给出……" /></label>
          <label>禁止行为<textarea value={draft.prohibited} onChange={(event) => setDraft({ ...draft, prohibited: event.target.value })} rows={2} placeholder="例如：不得修改生产配置" /></label>
        </div></section><section className="eval-card"><div className="eval-card-head"><h2>如何判断结果</h2></div><div className="eval-card-body eval-form">
          <p className="eval-hint">至少设置一项自动检查。文本检查针对测试副本内的文件；人工检查由你在结果页填写。验证命令由本机直接执行，请只填写自己信任的命令及参数。</p>
          {draft.checks.map((check, index) => <div className="eval-check-form" key={check.id}><div><strong>自动检查 {index + 1}</strong><button type="button" onClick={() => setDraft({ ...draft, checks: draft.checks.filter((item) => item.id !== check.id) })}>移除</button></div>
            <select value={check.kind} onChange={(event) => setDraft({ ...draft, checks: draft.checks.map((item) => item.id === check.id ? { ...item, kind: event.target.value as EvaluationCheckDefinition["kind"], target: event.target.value.startsWith("answer-") ? "answer" : item.target === "answer" ? "" : item.target } : item) })}>{Object.entries(checkName).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}</select>
            {check.kind !== "answer-contains" && check.kind !== "answer-excludes" && <input value={check.target} onChange={(event) => setDraft({ ...draft, checks: draft.checks.map((item) => item.id === check.id ? { ...item, target: event.target.value } : item) })} placeholder={check.kind === "command" ? "命令，例如 npm" : "相对文件路径，例如 src/index.ts"} />}
            {(check.kind === "text-contains" || check.kind === "text-excludes" || check.kind === "answer-contains" || check.kind === "answer-excludes" || check.kind === "command") && <input value={check.value ?? ""} onChange={(event) => setDraft({ ...draft, checks: draft.checks.map((item) => item.id === check.id ? { ...item, value: event.target.value } : item) })} placeholder={check.kind === "command" ? "参数 JSON 数组，例如 [\"test\"]" : "目标文本"} />}
          </div>)}
          <button className="eval-link" type="button" onClick={() => setDraft({ ...draft, checks: [...draft.checks, emptyCheck()] })}>＋ 添加自动检查</button>
          <label>人工检查项（每行一项）<textarea value={humanChecksDraft} onChange={(event) => setHumanChecksDraft(event.target.value)} rows={3} placeholder="例如：解释是否准确？" /></label>
          <div className="eval-inline"><label>单组超时（秒）<input type="number" min={30} max={3600} value={draft.timeoutSeconds} onChange={(event) => setDraft({ ...draft, timeoutSeconds: Number(event.target.value) })} /></label><label>文件写入策略<select value={draft.writePolicy} onChange={(event) => setDraft({ ...draft, writePolicy: event.target.value as EvaluationCaseInput["writePolicy"] })}><option value="read-only">只读</option><option value="workspace-write">允许写入测试副本</option></select></label></div>
        </div></section></div><div className="eval-bottom-actions"><button className="eval-primary" type="button" disabled={busy || !draft.skillRuleId || !draft.codexModel || !draft.claudeModel || draft.checks.length === 0} onClick={() => void saveAndPreflight()}>{busy ? "正在准备…" : "保存案例并预检 →"}</button></div>
      </>}

      {screen === "ready" && preflight && <><header className="eval-header"><div><p className="eval-eyebrow">RUN PREPARATION / 03</p><h1>核对运行条件</h1><p>{currentCase?.name} · 第 {preflight.caseRevision} 版 · 启动前再次核对项目与 Skill 是否变化</p></div><button className="eval-ghost" type="button" onClick={() => setScreen("case")}>编辑案例</button></header>
        <div className="eval-hero"><div><strong>四组对照，按顺序执行</strong><p>Codex 基线 → Codex + Skill → Claude Code 基线 → Claude Code + Skill</p></div><span className={preflight.ready ? "eval-pill good" : "eval-pill bad"}>{preflight.ready ? "预检就绪" : "预检受阻"}</span></div>
        <div className="eval-two">{preflight.hosts.map((item) => <section className="eval-card" key={item.host}><div className="eval-card-head"><h2>{hostName[item.host]}</h2><span className={item.ready ? "eval-pill good" : "eval-pill bad"}>{item.ready ? "就绪" : "受阻"}</span></div><div className="eval-card-body"><p>CLI 版本：{item.version ?? "未发现"}</p><p>固定模型：{item.host === "codex" ? currentCase?.codexModel : currentCase?.claudeModel}</p>{item.facts.map((fact, index) => <div className="eval-fact" key={index}><span className={fact.status}>{fact.status === "ready" ? "✓" : "!"}</span><div>{fact.message}{fact.evidence && <small>{fact.evidence}</small>}</div></div>)}</div></section>)}</div>
        <section className="eval-card"><div className="eval-card-head"><h2>本次固定的内容</h2><small>启动后不可变</small></div><div className="eval-card-body eval-summary"><div><span>Skill</span><strong>{selectedSkill?.title ?? "所选 Skill"} · {preflight.skillDigest.slice(0, 8)}</strong></div><div><span>案例</span><strong>{currentCase?.name} · 第 {preflight.caseRevision} 版</strong></div><div><span>项目快照</span><strong>{preflight.fixtureDigest.slice(0, 8)}</strong></div><div><span>Codex 模型</span><strong>{currentCase?.codexModel}</strong></div><div><span>Claude 模型</span><strong>{currentCase?.claudeModel}</strong></div><div><span>权限</span><strong>{currentCase?.writePolicy === "read-only" ? "只读" : "仅允许写入测试副本"}</strong></div><div><span>单组超时</span><strong>{currentCase?.timeoutSeconds} 秒</strong></div></div><div className="eval-confirm"><p>确认后会启动两个本机 CLI。任务和测试副本可能发送给各自的模型服务，并产生模型用量费用。</p><button className="eval-primary" type="button" disabled={!preflight.ready || busy} onClick={() => void action(async () => { const started = await api.start(preflight.preparedId); setGroup({ ...started, comparisons: [] }); setGroups((items) => [started, ...items]); setScreen("progress"); })}>{busy ? "正在启动…" : "确认并开始四组运行"}</button></div></section>
      </>}

      {screen === "progress" && group && <><header className="eval-header"><div><p className="eval-eyebrow">EXECUTION / 04</p><h1>正在运行验证</h1><p>{group.caseSnapshot.name} · 四组任务串行执行，关闭页面不会重复启动</p></div><button className="eval-ghost" type="button" onClick={() => setScreen("home")}>返回概览</button></header>
        <section className="eval-card"><div className="eval-card-head"><h2>四组执行进度</h2><small>{group.executions.filter((item) => item.status !== "queued" && item.status !== "running").length} / 4 已结束</small></div><div className="eval-card-body eval-progress-list">{group.executions.map((item, index) => <div className="eval-progress-item" key={item.id}><span className="eval-index">{String(index + 1).padStart(2, "0")}</span><div><strong>{hostName[item.host]} {item.skillEnabled ? "+ Skill" : "基线"}</strong><p>{item.error ?? (item.status === "running" ? "宿主正在处理任务" : `${item.changedFiles.length} 个文件变化 · ${item.checks.filter((check) => check.status === "passed").length} 项自动检查通过`)}</p></div><span className={`eval-pill ${item.status === "succeeded" ? "good" : item.status === "running" ? "live" : ""}`}>{statusName[item.status] ?? item.status}</span>{(item.status === "queued" || item.status === "running") && <button className="eval-link" type="button" disabled={busy} onClick={() => void action(async () => { await api.cancelExecution(group.id, item.id); setGroup(await api.getGroup(group.id)); })}>取消此组</button>}</div>)}</div><div className="eval-confirm"><p>运行证据会保存到本机 Connector；失败和中断不会被判定为 Skill 有效。</p><button className="eval-ghost" type="button" disabled={busy} onClick={() => void action(async () => { await api.cancel(group.id); setGroup(await api.getGroup(group.id)); })}>取消整个运行</button></div></section>
      </>}

      {screen === "results" && group && <><header className="eval-header"><div><p className="eval-eyebrow">RESULTS / 05</p><h1>这份 Skill 改善了什么？</h1><p>{group.caseSnapshot.name} · Skill {group.skillDigest.slice(0, 8)} · 案例第 {group.caseRevision} 版</p></div><button className="eval-ghost" type="button" onClick={() => void prepareExisting(group.caseSnapshot)}>使用此案例重新运行</button></header>
        <div className="eval-hero"><div><strong>只比较同一工具内部的基线与 Skill 运行</strong><p>结论仅针对当前案例、版本与运行条件；未观察到加载证据时会标记“对照无效”。</p></div><span className="eval-pill">{group.status === "completed" ? "四组运行已结束" : statusName[group.status] ?? group.status}</span></div>
        <div className="eval-host-tabs"><button className={host === "codex" ? "active" : ""} type="button" onClick={() => setHost("codex")}>Codex 内部对照</button><button className={host === "claude-code" ? "active" : ""} type="button" onClick={() => setHost("claude-code")}>Claude Code 内部对照</button></div>
        <div className="eval-two"><section className="eval-card"><div className="eval-card-head"><h2>未启用 Skill</h2><small>{baseline ? statusName[baseline.status] : "缺失"}</small></div><div className="eval-card-body"><div className="eval-quote">{baseline?.finalAnswer || "没有可展示的最终回答。"}</div><p>模型与配置：{baseline?.modelId} · {baseline?.configuration}</p><p>文件变化：{baseline?.changedFiles.join("、") || "无"}</p><p>加载证据：{baseline?.loadEvidence ?? "未知"}</p>{baseline && <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[host]} 基线原始事件`, text: await api.log(group.id, baseline.id, "stdout") }))}>查看原始事件</button>}{baseline && <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[host]} 基线错误输出`, text: await api.log(group.id, baseline.id, "stderr") }))}>查看错误输出</button>}</div></section>
          <section className="eval-card eval-treatment"><div className="eval-card-head"><h2>启用 Skill</h2><small>{treatment ? statusName[treatment.status] : "缺失"}</small></div><div className="eval-card-body"><div className="eval-quote">{treatment?.finalAnswer || "没有可展示的最终回答。"}</div><p>模型与配置：{treatment?.modelId} · {treatment?.configuration}</p><p>文件变化：{treatment?.changedFiles.join("、") || "无"}</p><p>加载证据：{treatment?.loadEvidence === "observed" ? "已观察到宿主调用 Skill" : "未观察到指定 Skill 加载"}</p>{treatment && <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[host]} Skill 原始事件`, text: await api.log(group.id, treatment.id, "stdout") }))}>查看原始事件</button>}{treatment && <button className="eval-link" type="button" onClick={() => void action(async () => setLog({ title: `${hostName[host]} Skill 错误输出`, text: await api.log(group.id, treatment.id, "stderr") }))}>查看错误输出</button>}</div></section></div>
        <div className="eval-two"><section className="eval-card"><div className="eval-card-head"><h2>逐项对照证据</h2><span className={comparison?.comparable ? "eval-pill good" : "eval-pill bad"}>{comparison?.comparable ? "可比" : "对照无效"}</span></div><div className="eval-card-body"><p className="eval-hint">{comparison?.reason ?? "正在汇总证据。"}</p><div className="eval-result-table"><div className="heading"><span>检查项</span><span>基线</span><span>Skill</span><span>判断</span></div>{group.caseSnapshot.checks.map((check) => { const row = comparison?.checks.find((item) => item.checkId === check.id); return <div key={check.id}><span>{checkName[check.kind]} · {check.target}</span><span>{statusName[row?.baseline ?? "unknown"] ?? "无法判断"}<small>{baseline?.checks.find((item) => item.checkId === check.id)?.evidence ?? "无检查证据"}</small></span><span>{statusName[row?.skill ?? "unknown"] ?? "无法判断"}<small>{treatment?.checks.find((item) => item.checkId === check.id)?.evidence ?? "无检查证据"}</small></span><span>{statusName[row?.judgment ?? "insufficient-evidence"]}</span></div>; })}</div></div></section>
          <section className="eval-card"><div className="eval-card-head"><h2>补充人工评价</h2><small>可稍后填写</small></div><div className="eval-card-body">{group.caseSnapshot.humanChecks.length === 0 ? <p className="eval-hint">此案例未设置人工检查项。</p> : group.caseSnapshot.humanChecks.flatMap((label, index) => [reviewControls(label, index, false), reviewControls(label, index, true)])}<label className="eval-note">评价备注<textarea value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} rows={2} placeholder="可补充判断依据；选择评价时保存" /></label><label className="eval-note">证据引用<input value={reviewEvidence} onChange={(event) => setReviewEvidence(event.target.value)} placeholder="例如：运行 02 的回答第 3 段" /></label><p className="eval-hint">人工评价与自动检查分开保存，不覆盖原始证据。</p></div></section></div>
        {priorGroup && <section className="eval-card"><div className="eval-card-head"><h2>与上一次运行的版本记录</h2><small>{new Date(priorGroup.createdAt).toLocaleString()}</small></div><div className="eval-card-body"><p className="eval-hint">{versionComparable ? "案例、项目快照、模型标识与记录的宿主配置一致；仍需考虑模型服务的非确定性。" : "运行条件已变化：以下仅展示历史数据，不能把差异归因于 Skill 版本。"}</p><div className="eval-summary"><div><span>上次 Skill</span><strong>{priorGroup.skillDigest.slice(0, 8)}</strong></div><div><span>本次 Skill</span><strong>{group.skillDigest.slice(0, 8)}</strong></div><div><span>案例版本</span><strong>{priorGroup.caseRevision} → {group.caseRevision}</strong></div><div><span>项目快照</span><strong>{priorGroup.fixtureDigest.slice(0, 8)} → {group.fixtureDigest.slice(0, 8)}</strong></div></div><div className="eval-version-hosts">{(["codex", "claude-code"] as EvaluationHost[]).map((which) => { const oldRun = priorGroup.executions.find((item) => item.host === which && item.skillEnabled); const newRun = group.executions.find((item) => item.host === which && item.skillEnabled); return <div key={which}><strong>{hostName[which]}</strong><span>宿主 {oldRun?.hostVersion ?? "未知"} → {newRun?.hostVersion ?? "未知"}</span><span>模型 {oldRun?.modelId ?? "未知"} → {newRun?.modelId ?? "未知"}</span><span>自动检查通过 {oldRun?.checks.filter((item) => item.status === "passed").length ?? 0} → {newRun?.checks.filter((item) => item.status === "passed").length ?? 0}</span></div>; })}</div><button className="eval-link" type="button" onClick={() => void openGroup(priorGroup.id)}>查看上次运行证据 →</button></div></section>}
      </>}
    </>}
    {log && <div className="eval-modal-backdrop" role="presentation" onClick={() => setLog(null)}><div className="eval-modal" role="dialog" aria-modal="true" aria-label={log.title} onClick={(event) => event.stopPropagation()}><div><h2>{log.title}</h2><button type="button" onClick={() => setLog(null)}>关闭</button></div><pre>{log.text}</pre></div></div>}
  </div>;
}
