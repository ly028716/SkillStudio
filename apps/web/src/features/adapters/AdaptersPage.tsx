import { useEffect, useState } from "react";

import type { RuleFormat, ToolAdapterCapability, ToolAdapterCapabilityKey, ToolAdapterCapabilityStatus, ToolAdapterReport } from "@skillstudio/contracts";
import { getToolAdapters } from "../../api/client.js";
import { adapterEvidenceMeta } from "./evidence-labels.js";

const statusMeta: Record<ToolAdapterCapabilityStatus, { label: string; tone: string }> = {
  supported: { label: "支持", tone: "ready" },
  partial: { label: "部分支持", tone: "blocked" },
  unknown: { label: "待验证", tone: "unknown" },
  unsupported: { label: "暂不支持", tone: "unsupported" },
};

const capabilityLabels: Record<ToolAdapterCapabilityKey, string> = {
  discovery: "发现",
  read: "读取",
  write: "写入",
  loadVerification: "宿主加载验证",
};

const formatLabels: Record<RuleFormat, string> = { agents: "AGENTS.md", claude: "CLAUDE.md", skill: "SKILL.md", "tool-rule": "宿主原生规则 Markdown" };
export function adapterFormatLabel(format: RuleFormat): string { return formatLabels[format]; }
const scopeLabels = { repository: "仓库", user: "用户", system: "系统", not_configured: "未配置" } as const;

function EvidenceList({ capability }: { capability: ToolAdapterCapability }) {
  if (capability.evidence.length === 0) return <p className="adapter-no-evidence">暂无证据。此项保持待验证，不推断支持。</p>;
  return <ul className="adapter-evidence">
    {capability.evidence.map((item, index) => <li key={`${item.source}-${index}`}>
      <div className="adapter-evidence-heading"><span className={`adapter-evidence-kind ${item.kind}`}>{adapterEvidenceMeta(item.kind).label}</span>
        <span className="adapter-evidence-source">来源：{item.url === undefined ? item.source : <a href={item.url} target="_blank" rel="noreferrer">{item.source}</a>}</span></div>
      <p className="adapter-evidence-claim">{item.claim}</p>
      <p className="adapter-evidence-scope">{adapterEvidenceMeta(item.kind).scope}</p>
    </li>)}
  </ul>;
}

function AdapterCard({ report }: { report: ToolAdapterReport }) {
  const overall = statusMeta[report.status];
  return <article className="adapter-card">
    <header className="adapter-header">
      <div><p className="eyebrow">TOOL ADAPTER</p><h2>{report.displayName}</h2><p>{report.summary}</p></div>
      <span className={`status-pill ${overall.tone}`}>{overall.label}</span>
    </header>
    <div className="adapter-content">
      <section className="adapter-section" aria-label={`${report.displayName} 支持格式`}>
        <h3>支持格式</h3>
        <div className="adapter-format-list">{report.supportedFormats.length === 0 ? <span>尚未确认</span> : report.supportedFormats.map((format) => <span key={format}>{adapterFormatLabel(format)}</span>)}</div>
      </section>
      <section className="adapter-section" aria-label={`${report.displayName} 发现位置`}>
        <h3>发现位置</h3>
        <ul className="adapter-locations">{report.locations.map((location) => <li key={`${location.scope}-${location.pattern}`}>
          <span>{scopeLabels[location.scope]}</span><code>{location.pattern}</code><p>{location.purpose}</p>
        </li>)}</ul>
      </section>
      <section className="adapter-section" aria-label={`${report.displayName} 能力与证据`}>
        <h3>能力与证据</h3>
        <ul className="adapter-capabilities">{report.capabilities.map((capability) => {
          const status = statusMeta[capability.status];
          return <li key={capability.key}>
            <div className="adapter-capability-heading"><strong>{capabilityLabels[capability.key]}</strong><span className={`status-text ${status.tone}`}>{status.label}</span></div>
            <p>{capability.summary}</p>
            <EvidenceList capability={capability} />
          </li>;
        })}</ul>
      </section>
    </div>
  </article>;
}

export function AdaptersPage({ connectorBaseUrl }: { connectorBaseUrl: string }) {
  const [reports, setReports] = useState<ToolAdapterReport[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [requestVersion, setRequestVersion] = useState(0);

  useEffect(() => {
    let current = true;
    setReports(null);
    setUnavailable(false);
    void getToolAdapters(fetch, connectorBaseUrl).then(
      (next) => { if (current) setReports(next); },
      () => { if (current) setUnavailable(true); },
    );
    return () => { current = false; };
  }, [connectorBaseUrl, requestVersion]);

  return <section className="adapters-page" aria-labelledby="adapters-title" aria-busy={reports === null && !unavailable}>
    <header className="workspace-header"><div><p className="breadcrumbs">能力矩阵 <span>/</span> 工具适配器</p><h1 id="adapters-title">工具适配器与证据</h1><p className="subtitle">查看支持的规则格式、发现位置和每项能力的依据。官方文档描述的是宿主约定，不是本机加载证明。</p></div><div className="scope-stamp"><span>范围</span><strong>文档依据 · 非运行探测</strong></div></header>
    <div className="adapter-boundary"><strong>状态边界</strong><p>“支持读取 / 写入”指 SkillStudio 在已授权根目录中的文件能力。除非明确显示本机运行证据，否则不代表目标工具已安装、已发现或已加载规则。</p></div>
    {reports === null && !unavailable && <div className="state-panel loading"><span className="pulse" aria-hidden="true" /><div><p className="eyebrow">CONNECTOR</p><h2>正在读取适配器证据</h2><p>此清单为静态能力描述，不会启动目标工具。</p></div></div>}
    {unavailable && <div className="state-panel unavailable"><span className="state-symbol" aria-hidden="true">◇</span><div><p className="eyebrow">CONNECTOR UNAVAILABLE</p><h2>无法连接本地连接器</h2><p>请确认本地 Connector 正在监听，然后重新读取适配器状态。</p><button className="retry-button" type="button" onClick={() => setRequestVersion((value) => value + 1)}>重新读取</button></div></div>}
    {reports !== null && <div className="adapter-grid">{reports.map((report) => <AdapterCard key={report.id} report={report} />)}</div>}
  </section>;
}
