import React, { useEffect, useState } from "react";

import type { CreateSyncPreviewRequest, RuleDetail, RuleFormat, RuleRoot, SyncPreview, SyncRecord } from "@skillstudio/contracts";
import { ConnectorUnavailableError, SyncRequestError, type ConnectorSessionClient } from "../../api/client.js";

type DiffLine = { kind: "same" | "added" | "removed"; text: string };

/** Diff only the two bodies returned by the Connector in this preview. */
export function buildLineDiff(before: string, after: string): DiffLine[] {
  const oldLines = before === "" ? [] : before.split("\n");
  const newLines = after === "" ? [] : after.split("\n");
  if (oldLines.length * newLines.length > 40_000) {
    const rows: DiffLine[] = [];
    for (let index = 0; index < Math.max(oldLines.length, newLines.length); index++) {
      if (oldLines[index] === newLines[index]) rows.push({ kind: "same", text: oldLines[index]! });
      else {
        if (oldLines[index] !== undefined) rows.push({ kind: "removed", text: oldLines[index]! });
        if (newLines[index] !== undefined) rows.push({ kind: "added", text: newLines[index]! });
      }
    }
    return rows;
  }
  const counts = Array.from({ length: oldLines.length + 1 }, () => new Uint32Array(newLines.length + 1));
  for (let i = oldLines.length - 1; i >= 0; i--) for (let j = newLines.length - 1; j >= 0; j--) {
    counts[i]![j] = oldLines[i] === newLines[j] ? counts[i + 1]![j + 1]! + 1 : Math.max(counts[i + 1]![j]!, counts[i]![j + 1]!);
  }
  const lines: DiffLine[] = [];
  let i = 0; let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      lines.push({ kind: "same", text: oldLines[i]! }); i++; j++;
    } else if (i < oldLines.length && (j === newLines.length || counts[i + 1]![j]! >= counts[i]![j + 1]!)) {
      lines.push({ kind: "removed", text: oldLines[i++]! });
    } else {
      lines.push({ kind: "added", text: newLines[j++]! });
    }
  }
  return lines;
}

export function syncOutcomeLabel(status: SyncRecord["status"]): string {
  switch (status) {
    case "created": return "目标文件已写入（新建）。工具是否发现或加载该规则尚未验证。";
    case "updated": return "目标文件已写入（更新）。工具是否发现或加载该规则尚未验证。";
    case "unchanged": return "目标内容未变化，无需改写文件。工具是否发现或加载该规则尚未验证。";
    case "conflict": return "目标已变化，请重新载入并重新预览。";
    case "failed": return "同步失败，请检查原因并重新预览。";
  }
}

const formatLabel: Record<RuleFormat, string> = { agents: "AGENTS.md", claude: "CLAUDE.md", skill: "SKILL.md" };
const targetStateLabel = { missing: "将新建", existing: "将更新", unchanged: "内容未变化" } as const;

export function SyncPreviewView({ preview, confirming, stale, onConfirm }: { preview: SyncPreview; confirming: boolean; stale: boolean; onConfirm: () => void }) {
  const expired = Date.now() >= Date.parse(preview.expiresAt);
  const diff = buildLineDiff(preview.target.currentContent ?? "", preview.content);
  return <section className="sync-preview" aria-label="同步预览">
    <div className="sync-preview-head"><h3>转换 / 同步预览</h3><strong>{targetStateLabel[preview.target.state]}</strong></div>
    <dl className="sync-facts"><dt>源文件</dt><dd>{preview.source.path} · {formatLabel[preview.source.format]}</dd><dt>源版本</dt><dd>{preview.source.version}</dd><dt>目标绝对路径</dt><dd><code>{preview.target.absolutePath}</code></dd><dt>目标格式</dt><dd>{formatLabel[preview.target.format]}</dd><dt>目标当前版本</dt><dd>{preview.target.contentVersion ?? "尚不存在"}</dd><dt>预览有效至</dt><dd>{preview.expiresAt}</dd></dl>
    {preview.warnings.length > 0 && <div className="sync-warnings"><h4>映射提示与阻断项</h4><ul>{preview.warnings.map((warning, index) => <li key={index} className={warning.kind}>{warning.field ? `${warning.field}：` : ""}{warning.message}</li>)}</ul></div>}
    <label className="content-field">目标正文（只读）<textarea className="rule-source sync-result" value={preview.content} readOnly /></label>
    <div className="sync-diff"><h4>与目标当前内容的行级差异</h4><div role="list" aria-label="行级差异">{diff.map((line, index) => <div role="listitem" key={index} className={`sync-diff-line ${line.kind}`}><span aria-label={line.kind === "added" ? "新增" : line.kind === "removed" ? "删除" : "未变化"}>{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}</span><code>{line.text || " "}</code></div>)}</div></div>
    {(expired || stale) && <p className="write-error" role="alert">{expired ? "预览已过期" : "当前预览不可继续"}，请重新生成预览。</p>}
    <p className="sync-confirm-note">确认会写入所示目标文件。预览和取消不会写入；写入后仍需由目标工具自行发现或加载。</p>
    <button type="button" className="primary-action" disabled={!preview.canConfirm || confirming || stale || expired} onClick={onConfirm}>{confirming ? "正在写入…" : "确认写入目标文件"}</button>
  </section>;
}

export interface SyncPreviewPanelProps {
  api: ConnectorSessionClient;
  source: RuleDetail;
  roots: RuleRoot[];
  onComplete(record: SyncRecord): void;
  onCancel(): void;
  onReloadSource?(): void;
}

export function SyncPreviewPanel({ api, source, roots, onComplete, onCancel, onReloadSource }: SyncPreviewPanelProps) {
  const [rootId, setRootId] = useState(roots[0]?.id ?? "");
  const [directory, setDirectory] = useState(".");
  const [format, setFormat] = useState<RuleFormat>(source.format);
  const [skillName, setSkillName] = useState("");
  const [skillDescription, setSkillDescription] = useState("");
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [busy, setBusy] = useState<"preview" | "confirm" | null>(null);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState("");
  const [record, setRecord] = useState<SyncRecord | null>(null);
  const [, setClock] = useState(0);

  useEffect(() => {
    if (preview === null) return;
    const delay = Date.parse(preview.expiresAt) - Date.now();
    const timer = window.setTimeout(() => setClock((value) => value + 1), Math.max(0, Math.min(delay, 2_147_483_647)));
    return () => window.clearTimeout(timer);
  }, [preview]);

  function changeForm(update: () => void) { if (busy !== null) return; update(); setPreview(null); setRecord(null); setStale(false); setError(""); }

  async function createPreview() {
    if (busy !== null || !rootId || (format === "skill" && (!skillName.trim() || !skillDescription.trim()))) return;
    const request: CreateSyncPreviewRequest = { sourceRuleId: source.id, sourceVersion: source.contentVersion,
      targetRootId: rootId, targetDirectory: directory, targetFormat: format,
      ...(format === "skill" ? { skillMetadata: { name: skillName.trim(), description: skillDescription.trim() } } : {}) };
    setBusy("preview"); setError(""); setRecord(null);
    try { setPreview(await api.createSyncPreview(request)); setStale(false); }
    catch (failure) { setError(failure instanceof SyncRequestError ? failure.message : "无法生成预览。请检查本地连接器后重试。"); }
    finally { setBusy(null); }
  }

  async function confirm() {
    if (preview === null || busy !== null || stale || !preview.canConfirm || Date.now() >= Date.parse(preview.expiresAt)) return;
    setBusy("confirm"); setError("");
    try { const result = await api.confirmSync(preview.previewId); setRecord(result); setStale(true); onComplete(result); }
    catch (failure) {
      if (failure instanceof SyncRequestError) {
        setError(failure.message + (failure.code === "CONFLICT" || failure.code === "ALREADY_EXISTS" || failure.code === "PREVIEW_EXPIRED" || failure.code === "NOT_FOUND" ? " 请重新载入源规则并生成新预览。" : ""));
        if (["CONFLICT", "ALREADY_EXISTS", "PREVIEW_EXPIRED", "NOT_FOUND", "UNAUTHORIZED", "PATH_OUTSIDE_ROOT"].includes(failure.code)) setStale(true);
      } else setError(failure instanceof ConnectorUnavailableError ? "连接器不可用，预览信息仍保留。请确认连接后重新预览。" : "确认失败，预览信息仍保留。请重试。");
    } finally { setBusy(null); }
  }

  return <section className="sync-panel" aria-label="转换或同步规则">
    <div className="create-panel-heading"><div><p className="eyebrow">RULE SYNC</p><h2>转换 / 同步规则</h2></div><button className="secondary-action" type="button" onClick={onCancel} disabled={busy !== null}>取消</button></div>
    <p className="sync-source">源：{source.relativePath} · {formatLabel[source.format]} · {source.contentVersion}</p>
    <div className="sync-fields"><label>授权目标根目录<select value={rootId} onChange={(event) => changeForm(() => setRootId(event.target.value))}>{roots.map((root) => <option key={root.id} value={root.id}>{root.path}</option>)}</select></label><label>根内相对目录<input value={directory} onChange={(event) => changeForm(() => setDirectory(event.target.value))} /></label><label>目标格式<select value={format} onChange={(event) => changeForm(() => setFormat(event.target.value as RuleFormat))}>{(Object.keys(formatLabel) as RuleFormat[]).map((item) => <option key={item} value={item}>{formatLabel[item]}</option>)}</select></label></div>
    {format === "skill" && <div className="sync-fields sync-skill-fields"><label>Skill 名称（必填）<input value={skillName} onChange={(event) => changeForm(() => setSkillName(event.target.value))} /></label><label>Skill 描述（必填）<input value={skillDescription} onChange={(event) => changeForm(() => setSkillDescription(event.target.value))} /></label></div>}
    <button type="button" className="secondary-action" disabled={busy !== null || !rootId || (format === "skill" && (!skillName.trim() || !skillDescription.trim()))} onClick={() => void createPreview()}>{busy === "preview" ? "正在生成预览…" : "生成预览"}</button>
    {error && <p className="write-error" role="alert">{error}</p>}
    {stale && record === null && onReloadSource && <button type="button" className="secondary-action" onClick={onReloadSource}>重新读取源规则</button>}
    {record && <p className="sync-outcome" role="status">{syncOutcomeLabel(record.status)}</p>}
    {preview && <SyncPreviewView preview={preview} confirming={busy === "confirm"} stale={stale} onConfirm={() => void confirm()} />}
  </section>;
}
