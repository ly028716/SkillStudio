import React, { useEffect, useReducer, useState } from "react";

import type { CreateSyncPreviewRequest, RuleDetail, RuleFormat, WritableRuleFormat, RuleRoot, SyncPreview, SyncRecord } from "@skillstudio/contracts";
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

export function SyncRecordsView({ records }: { records: SyncRecord[] }) {
  const newestFirst = [...records].sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  return <section className="create-panel" aria-label="最近同步记录">
    <div className="create-panel-heading"><div><p className="eyebrow">SYNC HISTORY</p><h2>最近同步记录</h2></div></div>
    <p className="sync-source">每个配对会话最多保留最近 100 条，保存在 Connector 本机数据目录，Connector 重启后可恢复；会话过期后清除。持久化记录不含规则正文或标题，只描述目标文件状态，不验证工具是否加载。撤销目录或目录身份变化后，涉及该目录的记录不再显示。清除浏览器 Cookie 后，只有重新授权原完整目录集合且路径和文件系统身份未变，才能恢复原历史。</p>
    {newestFirst.length === 0 ? <p className="empty-rules">暂无同步记录。</p> :
      <ol className="sync-records">{newestFirst.map((record) => <li key={record.id} className="sync-record">
        <time dateTime={record.time}>{record.time}</time>
        <dl className="rule-metadata"><dt>源</dt><dd>{record.source.rootId} / {record.source.path} · {formatLabel[record.source.format]}</dd>
          <dt>目标</dt><dd>{record.target.rootId} / {record.target.relativePath} · {formatLabel[record.target.format]}</dd>
          <dt>状态</dt><dd>{syncOutcomeLabel(record.status)}</dd>
          {(record.reason || record.errorCode) && <><dt>错误原因</dt><dd>{record.errorCode ? `${record.errorCode}：` : ""}{record.reason}</dd></>}</dl>
      </li>)}</ol>}
  </section>;
}

export interface SyncFormState { rootId: string; directory: string; format: WritableRuleFormat; skillName: string; skillDescription: string; }
export interface SyncPreviewState { preview: SyncPreview | null; busy: "preview" | "confirm" | null; stale: boolean; error: string; record: SyncRecord | null; }
type SyncPreviewAction =
  | { type: "formChanged" | "previewStarted" | "confirmStarted" }
  | { type: "previewSucceeded"; preview: SyncPreview }
  | { type: "previewFailed" | "confirmFailed" | "sourceReloadFailed"; error: string }
  | { type: "confirmSucceeded"; record: SyncRecord };

export function initialSyncPreviewState(): SyncPreviewState {
  return { preview: null, busy: null, stale: false, error: "", record: null };
}

export function syncPreviewReducer(state: SyncPreviewState, action: SyncPreviewAction): SyncPreviewState {
  switch (action.type) {
    case "formChanged": return initialSyncPreviewState();
    case "previewStarted": return { ...state, busy: "preview", stale: true, error: "", record: null };
    case "previewSucceeded": return { ...state, preview: action.preview, busy: null, stale: false, error: "" };
    case "previewFailed": return { ...state, busy: null, stale: true, error: action.error };
    case "confirmStarted": return { ...state, busy: "confirm", error: "" };
    case "confirmSucceeded": return { ...state, busy: null, stale: true, record: action.record };
    case "confirmFailed": return { ...state, busy: null, stale: true, error: action.error };
    case "sourceReloadFailed": return { ...state, error: action.error };
  }
}

export function createSyncActions({ api, source, getForm, getState, dispatch, onComplete, onCancel, onReloadSource, onConfirmSettled }: {
  api: ConnectorSessionClient;
  source: RuleDetail;
  getForm(): SyncFormState;
  getState(): SyncPreviewState;
  dispatch(action: SyncPreviewAction): void;
  onComplete(record: SyncRecord): void;
  onCancel(): void;
  onReloadSource?: (() => Promise<void>) | undefined;
  onConfirmSettled?: (() => void) | undefined;
}) {
  // Keep action guards current even before React commits a batched reducer update.
  let currentState = getState();
  function emit(action: SyncPreviewAction) {
    currentState = syncPreviewReducer(currentState, action);
    dispatch(action);
  }
  return {
    formChanged() { if (currentState.busy === null) emit({ type: "formChanged" }); },
    async createPreview() {
      const form = getForm();
      const needsMetadata = form.format === "skill" && source.format !== "skill";
      if (currentState.busy !== null || !form.rootId || (needsMetadata && (!form.skillName.trim() || !form.skillDescription.trim()))) return;
      const request: CreateSyncPreviewRequest = { sourceRuleId: source.id, sourceVersion: source.contentVersion,
        targetRootId: form.rootId, targetDirectory: form.directory, targetFormat: form.format,
        ...(needsMetadata ? { skillMetadata: { name: form.skillName.trim(), description: form.skillDescription.trim() } } : {}) };
      emit({ type: "previewStarted" });
      try { emit({ type: "previewSucceeded", preview: await api.createSyncPreview(request) }); }
      catch (failure) {
        const detail = failure instanceof SyncRequestError ? failure.message : "无法生成预览。请检查本地连接器。";
        emit({ type: "previewFailed", error: `${detail} 旧预览不可确认，请重新预览。` });
      }
    },
    async confirm() {
      const current = currentState.preview;
      if (current === null || currentState.busy !== null || currentState.stale || !current.canConfirm || Date.now() >= Date.parse(current.expiresAt)) return;
      emit({ type: "confirmStarted" });
      try { const record = await api.confirmSync(current.previewId); emit({ type: "confirmSucceeded", record }); onComplete(record); }
      catch (failure) {
        const detail = failure instanceof SyncRequestError ? failure.message
          : failure instanceof ConnectorUnavailableError ? "连接器不可用。" : "确认失败。";
        emit({ type: "confirmFailed", error: `${detail} 表单和当前预览已保留，请重新预览。` });
      } finally { onConfirmSettled?.(); }
    },
    cancel() { if (currentState.busy === null) onCancel(); },
    async reloadSource() {
      if (!onReloadSource || currentState.busy !== null) return;
      try { await onReloadSource(); }
      catch { emit({ type: "sourceReloadFailed", error: "重新读取源规则失败。表单和预览仍保留，请检查连接器后重试。" }); }
    },
  };
}

const formatLabel: Record<RuleFormat, string> = { agents: "AGENTS.md", claude: "CLAUDE.md", skill: "SKILL.md", "tool-rule": "宿主原生规则 Markdown" };
const writableFormats: WritableRuleFormat[] = ["agents", "claude", "skill"];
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
  onReloadSource?(): Promise<void>;
  onConfirmSettled?(): void;
}

export function SyncPreviewPanel({ api, source, roots, onComplete, onCancel, onReloadSource, onConfirmSettled }: SyncPreviewPanelProps) {
  const [rootId, setRootId] = useState(roots[0]?.id ?? "");
  const [directory, setDirectory] = useState(".");
  const [format, setFormat] = useState<WritableRuleFormat>(source.format === "tool-rule" ? "agents" : source.format);
  const [skillName, setSkillName] = useState("");
  const [skillDescription, setSkillDescription] = useState("");
  const [state, dispatch] = useReducer(syncPreviewReducer, undefined, initialSyncPreviewState);
  const { preview, busy, stale, error, record } = state;
  const [, setClock] = useState(0);
  const actions = createSyncActions({ api, source,
    getForm: () => ({ rootId, directory, format, skillName, skillDescription }), getState: () => state,
    dispatch, onComplete, onCancel, onReloadSource, onConfirmSettled });

  useEffect(() => {
    if (preview === null) return;
    const delay = Date.parse(preview.expiresAt) - Date.now();
    const timer = window.setTimeout(() => setClock((value) => value + 1), Math.max(0, Math.min(delay, 2_147_483_647)));
    return () => window.clearTimeout(timer);
  }, [preview]);

  function changeForm(update: () => void) { if (busy !== null) return; update(); actions.formChanged(); }
  const needsMetadata = format === "skill" && source.format !== "skill";

  return <section className="sync-panel" aria-label="转换或同步规则">
    <div className="create-panel-heading"><div><p className="eyebrow">RULE SYNC</p><h2>转换 / 同步规则</h2></div><button className="secondary-action" type="button" onClick={actions.cancel} disabled={busy !== null}>取消</button></div>
    <p className="sync-source">源：{source.relativePath} · {formatLabel[source.format]} · {source.contentVersion}</p>
    <div className="sync-fields"><label>授权目标根目录<select value={rootId} onChange={(event) => changeForm(() => setRootId(event.target.value))}>{roots.map((root) => <option key={root.id} value={root.id}>{root.path}</option>)}</select></label><label>根内相对目录<input value={directory} onChange={(event) => changeForm(() => setDirectory(event.target.value))} /></label><label>目标格式<select value={format} onChange={(event) => changeForm(() => setFormat(event.target.value as WritableRuleFormat))}>{writableFormats.map((item) => <option key={item} value={item}>{formatLabel[item]}</option>)}</select></label></div>
    {needsMetadata && <div className="sync-fields sync-skill-fields"><label>Skill 名称（必填）<input value={skillName} onChange={(event) => changeForm(() => setSkillName(event.target.value))} /></label><label>Skill 描述（必填）<input value={skillDescription} onChange={(event) => changeForm(() => setSkillDescription(event.target.value))} /></label></div>}
    <button type="button" className="secondary-action" disabled={busy !== null || !rootId || (needsMetadata && (!skillName.trim() || !skillDescription.trim()))} onClick={() => void actions.createPreview()}>{busy === "preview" ? "正在生成预览…" : "生成预览"}</button>
    {error && <p className="write-error" role="alert">{error}</p>}
    {stale && record === null && onReloadSource && <button type="button" className="secondary-action" disabled={busy !== null} onClick={() => void actions.reloadSource()}>重新读取源规则</button>}
    {record && <p className="sync-outcome" role="status">{syncOutcomeLabel(record.status)}</p>}
    {preview && <SyncPreviewView preview={preview} confirming={busy === "confirm"} stale={stale} onConfirm={() => void actions.confirm()} />}
  </section>;
}
