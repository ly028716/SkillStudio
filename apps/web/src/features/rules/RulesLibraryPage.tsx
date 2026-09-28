import { useEffect, useMemo, useState } from "react";

import type { RuleDetail, RuleFormat, RuleSummary } from "@skillstudio/contracts";
import { getRule, getRules } from "../../api/client.js";

export interface RuleFilters {
  query: string;
  rootId: string;
  format: "all" | RuleFormat;
}

export function filterRules(rules: RuleSummary[], filters: RuleFilters): RuleSummary[] {
  const query = filters.query.trim().toLocaleLowerCase();

  return rules.filter((rule) => {
    const matchesRoot = filters.rootId === "all" || rule.rootId === filters.rootId;
    const matchesFormat = filters.format === "all" || rule.format === filters.format;
    const searchable = `${rule.title}\n${rule.summary}\n${rule.relativePath}`.toLocaleLowerCase();
    return matchesRoot && matchesFormat && (query === "" || searchable.includes(query));
  });
}

export function ruleStatusLabel(status: RuleSummary["toolStatus"]): string {
  switch (status) {
    case "known_path": return "已知工具路径";
    case "generic": return "通用规则文件";
    case "unknown": return "工具归属待确认";
  }
}

const formatLabel: Record<RuleFormat, string> = {
  skill: "SKILL.md",
  claude: "CLAUDE.md",
  agents: "AGENTS.md",
};

export interface RulesLibraryPageProps {
  baseUrl: string;
}

export function RulesLibraryPage({ baseUrl }: RulesLibraryPageProps) {
  const [rules, setRules] = useState<RuleSummary[] | null>(null);
  const [filters, setFilters] = useState<RuleFilters>({ query: "", rootId: "all", format: "all" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RuleDetail | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let current = true;
    setRules(null);
    setError(false);
    void getRules(fetch, baseUrl).then(
      (result) => { if (current) setRules(result); },
      () => { if (current) setError(true); },
    );
    return () => { current = false; };
  }, [baseUrl]);

  useEffect(() => {
    let current = true;
    setDetail(null);
    if (selectedId === null) return () => { current = false; };
    void getRule(fetch, baseUrl, selectedId).then(
      (result) => { if (current) setDetail(result); },
      () => { if (current) setDetail(null); },
    );
    return () => { current = false; };
  }, [baseUrl, selectedId]);

  const visibleRules = useMemo(() => filterRules(rules ?? [], filters), [rules, filters]);
  const rootIds = useMemo(() => [...new Set((rules ?? []).map((rule) => rule.rootId))].sort(), [rules]);

  return (
    <section className="rules-library" aria-labelledby="rules-title">
      <header className="workspace-header">
        <div>
          <p className="breadcrumbs">规则库 <span>/</span> 只读索引</p>
          <h1 id="rules-title">多工具规则库</h1>
          <p className="subtitle">查看已发现规则的元数据与原文；页面不会加载、执行或修改任何工具规则。</p>
        </div>
        <div className="scope-stamp"><span>范围</span><strong>只读 · 原文按需查看</strong></div>
      </header>

      <div className="rule-filters" aria-label="规则筛选">
        <label>关键词<input value={filters.query} onChange={(event) => setFilters((value) => ({ ...value, query: event.target.value }))} placeholder="标题、摘要或路径" /></label>
        <label>根目录<select value={filters.rootId} onChange={(event) => setFilters((value) => ({ ...value, rootId: event.target.value }))}><option value="all">全部根目录</option>{rootIds.map((rootId) => <option key={rootId} value={rootId}>{rootId}</option>)}</select></label>
        <label>格式<select value={filters.format} onChange={(event) => setFilters((value) => ({ ...value, format: event.target.value as RuleFilters["format"] }))}><option value="all">全部格式</option>{(Object.keys(formatLabel) as RuleFormat[]).map((format) => <option key={format} value={format}>{formatLabel[format]}</option>)}</select></label>
      </div>

      {rules === null && !error && <div className="state-panel loading"><span className="pulse" aria-hidden="true" /><div><p className="eyebrow">RULE INDEX</p><h2>正在读取规则索引</h2><p>仅请求规则的路径、标题、摘要与状态元数据。</p></div></div>}
      {error && <div className="state-panel unavailable"><span className="state-symbol" aria-hidden="true">◇</span><div><p className="eyebrow">CONNECTOR UNAVAILABLE</p><h2>无法读取规则库</h2><p>请确认本地 Connector 可用，并已为本次会话提供规则根目录。</p></div></div>}
      {rules !== null && !error && <div className="rules-layout">
        <div className="rule-list" aria-live="polite">
          <p className="rule-count">{visibleRules.length} 条规则</p>
          {visibleRules.length === 0 && <p className="empty-rules">没有匹配的规则。</p>}
          {visibleRules.map((rule) => <button key={rule.id} type="button" className={`rule-item ${selectedId === rule.id ? "selected" : ""}`} onClick={() => setSelectedId(rule.id)}>
            <span className="rule-item-top"><strong>{rule.title}</strong><span className={`rule-status ${rule.toolStatus}`}>{ruleStatusLabel(rule.toolStatus)}</span></span>
            <span className="rule-path">{rule.relativePath}</span>
            <span className="rule-summary">{rule.summary}</span>
            <span className="rule-tags"><span>{formatLabel[rule.format]}</span><span>根：{rule.rootId}</span><span>指纹：{rule.contentVersion}</span></span>
          </button>)}
        </div>
        <aside className="rule-detail" aria-label="规则详情">
          {selectedId === null && <div className="detail-empty"><p className="eyebrow">DETAIL</p><h2>选择一条规则</h2><p>原文仅在你选择规则后读取，并以只读形式展示。</p></div>}
          {selectedId !== null && detail === null && <div className="detail-empty"><p className="eyebrow">DETAIL</p><h2>正在读取原文</h2><p>不会执行或写入规则文件。</p></div>}
          {detail !== null && <><p className="eyebrow">READ ONLY SOURCE</p><h2>{detail.title}</h2><dl className="rule-metadata"><dt>格式</dt><dd>{formatLabel[detail.format]}</dd><dt>路径</dt><dd>{detail.relativePath}</dd><dt>根目录</dt><dd>{detail.rootId}</dd><dt>指纹</dt><dd>{detail.contentVersion}</dd><dt>工具状态</dt><dd>{ruleStatusLabel(detail.toolStatus)}</dd></dl><textarea className="rule-source" value={detail.content} readOnly aria-label={`${detail.title} 原文`} /></>}
        </aside>
      </div>}
    </section>
  );
}
