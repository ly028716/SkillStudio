import React, { useMemo, useState } from "react";

import type { CapabilityFact, HarnessReport } from "@skillstudio/contracts";
import { createConnectorSessionClient } from "./api/client.js";
import { AdaptersPage } from "./features/adapters/AdaptersPage.js";
import { RulesLibraryPage } from "./features/rules/RulesLibraryPage.js";
import { EvaluationPage } from "./features/evaluation/EvaluationPage.js";

const connectorBaseUrl = import.meta.env?.VITE_CONNECTOR_BASE_URL ?? "";

const statusLabels: Record<CapabilityFact["status"], string> = {
  ready: "已就绪",
  blocked: "受阻",
  not_installed: "未发现",
  unknown: "待验证",
  unsupported: "M0 不支持",
};

function factFor(report: HarnessReport, key: CapabilityFact["key"]): CapabilityFact | undefined {
  return report.facts.find((fact) => fact.key === key);
}

export function reportHeadline(report: HarnessReport): string {
  const installation = factFor(report, "installation");
  const execution = factFor(report, "execution");

  if (report.kind === "hermes" && installation?.summary.includes("source checkout was found") && execution?.status === "blocked") {
    return "Hermes Agent · 已发现，运行时受阻";
  }

  if (
    report.kind === "deepseek"
    && installation?.summary.includes("source checkout was verified")
    && execution?.status === "unsupported"
  ) {
    return "DeepSeek Harness · 已发现源码，仅静态诊断";
  }

  return `${report.displayName} · ${statusLabels[installation?.status ?? "unknown"]}`;
}

export function App() {
  const [page, setPage] = useState<"evaluation" | "rules" | "adapters">("evaluation");
  const rulesApi = useMemo(() => createConnectorSessionClient(fetch, connectorBaseUrl), []);

  return (
    <div className="app-shell">
      <aside className="rail" aria-label="SkillStudio 导航">
        <a className="brand" href="#evaluation" onClick={(event) => { event.preventDefault(); setPage("evaluation"); }} aria-label="SkillStudio 工作台">
          <span className="brand-mark">S</span>
          <span><strong>SkillStudio</strong><small>Skill Effect Lab</small></span>
        </a>
        <nav>
          <a className={`nav-item ${page === "evaluation" ? "active" : ""}`} href="#evaluation" onClick={(event) => { event.preventDefault(); setPage("evaluation"); }}><span aria-hidden="true">◫</span> Skill 效果验证</a>
          <a className={`nav-item ${page === "rules" ? "active" : ""}`} href="#rules" onClick={(event) => { event.preventDefault(); setPage("rules"); }}><span aria-hidden="true">▤</span> 规则库</a>
          <a className={`nav-item ${page === "adapters" ? "active" : ""}`} href="#adapters" onClick={(event) => { event.preventDefault(); setPage("adapters"); }}><span aria-hidden="true">◎</span> 工具适配器</a>
        </nav>
        <div className="rail-note">
          <span className="muted-dot" aria-hidden="true" />
          本机 Connector · Codex &amp; Claude Code
        </div>
      </aside>

      <main id="workspace" className="workspace">
        {page === "evaluation"
          ? <EvaluationPage rulesApi={rulesApi} connectorBaseUrl={connectorBaseUrl} />
          : page === "rules"
            ? <RulesLibraryPage api={rulesApi} />
            : <AdaptersPage connectorBaseUrl={connectorBaseUrl} />}
      </main>
    </div>
  );
}
