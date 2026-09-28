import { useEffect, useMemo, useState } from "react";

import type { RuleDetail, RuleFormat, RuleSummary } from "@skillstudio/contracts";
import type { ConnectorSessionClient } from "../../api/client.js";

export interface RuleFilters { query: string; rootId: string; format: "all" | RuleFormat; }
export type RuleDetailState = { status: "idle" | "loading" } | { status: "ready"; detail: RuleDetail } | { status: "error" };

export function filterRules(rules: RuleSummary[], filters: RuleFilters): RuleSummary[] {
  const query = filters.query.trim().toLocaleLowerCase();
  return rules.filter((rule) => {
    const searchable = `${rule.title}\n${rule.summary}\n${rule.relativePath}`.toLocaleLowerCase();
    return (filters.rootId === "all" || rule.rootId === filters.rootId)
      && (filters.format === "all" || rule.format === filters.format)
      && (query === "" || searchable.includes(query));
  });
}

export function ruleStatusLabel(status: RuleSummary["toolStatus"]): string {
  switch (status) { case "known_path": return "已知工具路径"; case "generic": return "通用规则文件"; case "unknown": return "工具归属待确认"; }
}

/** Bootstrap stores the Bearer token only inside the supplied session-client closure. */
export async function pairAndLoadRules(api: ConnectorSessionClient, bootstrapToken: string, roots: string[]): Promise<RuleSummary[]> {
  await api.bootstrap(bootstrapToken, roots);
  return api.getRules();
}

/** The App retains this client while navigating away, so its in-memory session can be reused. */
export function restorePairedRules(api: ConnectorSessionClient): Promise<RuleSummary[]> {
  return api.getRules();
}

export async function loadRuleDetail(api: ConnectorSessionClient, id: string): Promise<RuleDetailState> {
  try { return { status: "ready", detail: await api.getRule(id) }; } catch { return { status: "error" }; }
}

const formatLabel: Record<RuleFormat, string> = { skill: "SKILL.md", claude: "CLAUDE.md", agents: "AGENTS.md" };
export interface RulesLibraryPageProps { api: ConnectorSessionClient; }

export function RulesLibraryPage({ api }: RulesLibraryPageProps) {
  const [rules, setRules] = useState<RuleSummary[] | null>(null);
  const [filters, setFilters] = useState<RuleFilters>({ query: "", rootId: "all", format: "all" });
  const [bootstrapToken, setBootstrapToken] = useState("");
  const [rootInput, setRootInput] = useState("");
  const [pairing, setPairing] = useState(false);
  const [pairingError, setPairingError] = useState(false);
  const [restoringSession, setRestoringSession] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailState, setDetailState] = useState<RuleDetailState>({ status: "idle" });
  const [detailRequest, setDetailRequest] = useState(0);

  useEffect(() => {
    let current = true;
    if (selectedId === null || rules === null) { setDetailState({ status: "idle" }); return () => { current = false; }; }
    setDetailState({ status: "loading" });
    void loadRuleDetail(api, selectedId).then((next) => { if (current) setDetailState(next); });
    return () => { current = false; };
  }, [api, detailRequest, rules, selectedId]);

  useEffect(() => {
    let current = true;
    void restorePairedRules(api).then(
      (restored) => { if (current) setRules(restored); },
      () => undefined,
    ).finally(() => { if (current) setRestoringSession(false); });
    return () => { current = false; };
  }, [api]);

  const visibleRules = useMemo(() => filterRules(rules ?? [], filters), [rules, filters]);
  const rootIds = useMemo(() => [...new Set((rules ?? []).map((rule) => rule.rootId))].sort(), [rules]);

  async function pair() {
    const roots = rootInput.split(/[\r\n,;]/).map((root) => root.trim()).filter(Boolean);
    if (bootstrapToken.trim() === "" || roots.length === 0) { setPairingError(true); return; }
    setPairing(true); setPairingError(false); setRules(null); setSelectedId(null);
    try { setRules(await pairAndLoadRules(api, bootstrapToken, roots)); } catch { setPairingError(true); } finally { setPairing(false); }
  }

  return <section className="rules-library" aria-labelledby="rules-title">
    <header className="workspace-header"><div><p className="breadcrumbs">规则库 <span>/</span> 只读索引</p><h1 id="rules-title">多工具规则库</h1><p className="subtitle">配对后仅查看已发现规则的元数据与原文；不会加载、执行或修改任何工具规则。</p></div><div className="scope-stamp"><span>范围</span><strong>只读 · 内存会话</strong></div></header>
    {rules === null && restoringSession && <div className="state-panel loading"><span className="pulse" aria-hidden="true" /><div><p className="eyebrow">SESSION</p><h2>正在恢复已配对会话</h2><p>若会话仍有效，将直接恢复规则索引。</p></div></div>}
    {rules === null && !restoringSession && <section className="pairing-panel" aria-labelledby="pairing-title"><p className="eyebrow">SESSION PAIRING</p><h2 id="pairing-title">配对本次规则会话</h2><p>输入一次性 bootstrap token 和要扫描的本地根目录。授权令牌仅保留在页面内存中，刷新页面后需重新配对。</p><label>Bootstrap token<input type="password" autoComplete="off" value={bootstrapToken} onChange={(event) => setBootstrapToken(event.target.value)} /></label><label>规则根目录<textarea value={rootInput} onChange={(event) => setRootInput(event.target.value)} placeholder="每行一个本地绝对路径" /></label>{pairingError && <p className="pairing-error" role="alert">配对失败。请确认 token、根目录与本地 Connector，然后重试。</p>}<button className="pair-button" type="button" disabled={pairing} onClick={() => void pair()}>{pairing ? "正在配对…" : "配对并读取规则"}</button></section>}
    {rules !== null && <><div className="rule-filters" aria-label="规则筛选"><label>关键词<input value={filters.query} onChange={(event) => setFilters((value) => ({ ...value, query: event.target.value }))} placeholder="标题、摘要或路径" /></label><label>根目录<select value={filters.rootId} onChange={(event) => setFilters((value) => ({ ...value, rootId: event.target.value }))}><option value="all">全部根目录</option>{rootIds.map((rootId) => <option key={rootId} value={rootId}>{rootId}</option>)}</select></label><label>格式<select value={filters.format} onChange={(event) => setFilters((value) => ({ ...value, format: event.target.value as RuleFilters["format"] }))}><option value="all">全部格式</option>{(Object.keys(formatLabel) as RuleFormat[]).map((format) => <option key={format} value={format}>{formatLabel[format]}</option>)}</select></label></div>
      <div className="rules-layout"><div className="rule-list" aria-live="polite"><p className="rule-count">{visibleRules.length} 条规则</p>{visibleRules.length === 0 && <p className="empty-rules">没有匹配的规则。</p>}{visibleRules.map((rule) => <button key={rule.id} type="button" className={`rule-item ${selectedId === rule.id ? "selected" : ""}`} onClick={() => setSelectedId(rule.id)}><span className="rule-item-top"><strong>{rule.title}</strong><span className={`rule-status ${rule.toolStatus}`}>{ruleStatusLabel(rule.toolStatus)}</span></span><span className="rule-path">{rule.relativePath}</span><span className="rule-summary">{rule.summary}</span><span className="rule-tags"><span>{formatLabel[rule.format]}</span><span>根：{rule.rootId}</span><span>指纹：{rule.contentVersion}</span></span></button>)}</div>
        <aside className="rule-detail" aria-label="规则详情">{detailState.status === "idle" && <div className="detail-empty"><p className="eyebrow">DETAIL</p><h2>选择一条规则</h2><p>原文仅在选择规则后经已配对会话读取，并以只读形式展示。</p></div>}{detailState.status === "loading" && <div className="detail-empty"><p className="eyebrow">DETAIL</p><h2>正在读取原文</h2><p>不会执行或写入规则文件。</p></div>}{detailState.status === "error" && <div className="detail-empty"><p className="eyebrow">DETAIL UNAVAILABLE</p><h2>无法读取规则原文</h2><p>会话可能已过期，或规则已不可用。</p><button className="retry-button" type="button" onClick={() => setDetailRequest((value) => value + 1)}>重新读取</button></div>}{detailState.status === "ready" && <><p className="eyebrow">READ ONLY SOURCE</p><h2>{detailState.detail.title}</h2><dl className="rule-metadata"><dt>格式</dt><dd>{formatLabel[detailState.detail.format]}</dd><dt>路径</dt><dd>{detailState.detail.relativePath}</dd><dt>根目录</dt><dd>{detailState.detail.rootId}</dd><dt>指纹</dt><dd>{detailState.detail.contentVersion}</dd><dt>工具状态</dt><dd>{ruleStatusLabel(detailState.detail.toolStatus)}</dd></dl><textarea className="rule-source" value={detailState.detail.content} readOnly aria-label={`${detailState.detail.title} 原文`} /></>}</aside>
      </div></>}
  </section>;
}
