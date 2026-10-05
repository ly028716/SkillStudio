import React, { useEffect, useMemo, useRef, useState } from "react";

import type { CreateRuleRequest, RuleDetail, RuleFormat, WritableRuleFormat, RuleRoot, RuleRootSuggestion, RootSuggestionId, RuleScanIssue, RuleSummary, RuleWriteConflict, SyncRecord } from "@skillstudio/contracts";
import { ConnectorUnavailableError, PairingRequestError, RuleWriteConflictError, RuleWriteRequestError, SessionRestoreError, SyncRequestError, type ConnectorSessionClient } from "../../api/client.js";
import { validateRuleDraft } from "./rule-draft-validation.js";
import { createScanTargets, markScanTarget, scanProgressLabel, scanTargetStatusLabel, type ScanProgressTarget } from "./scan-progress.js";
import { SyncPreviewPanel, SyncRecordsView, syncOutcomeLabel } from "../sync/SyncPreviewPanel.js";

export interface RuleFilters { query: string; rootId: string; format: "all" | RuleFormat; }
export type RuleDetailState = { status: "idle" | "loading" } | { status: "ready"; detail: RuleDetail } | { status: "error" };
interface RootScanOutcome {
  rootId: string;
  rootPath: string;
  scannedAt: string;
  ruleCount: number | null;
  issues: RuleScanIssue[];
  error?: string;
}
interface ManualScanState {
  status: "idle" | "scanning" | "complete";
  currentRootId: string | null;
  progressTargets: ScanProgressTarget[];
  outcomes: RootScanOutcome[];
}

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

/** Bootstrap uses the one-time token once; the Connector keeps the session in an HttpOnly cookie. */
export async function pairAndLoadRules(api: ConnectorSessionClient, bootstrapToken: string, roots: string[], suggestionIds?: RootSuggestionId[]): Promise<RuleSummary[]> {
  await api.bootstrap(bootstrapToken, roots, suggestionIds);
  return api.getRules();
}

function manualRootPaths(input: string): string[] {
  return input.split(/[\r\n,;]/).map((root) => root.trim()).filter(Boolean);
}

export function canPairRules(token: string, input: string, selectedIds: RootSuggestionId[]): boolean {
  return token.trim() !== "" && (manualRootPaths(input).length > 0 || selectedIds.length > 0);
}

export function pairingErrorMessage(error: unknown): string {
  return error instanceof PairingRequestError ? error.message : "配对失败。请确认 token、根目录与本地 Connector，然后重试。";
}

export function PairingRootSuggestions({ suggestions, selectedIds, onToggle, disabled = false }: {
  suggestions: RuleRootSuggestion[]; selectedIds: RootSuggestionId[];
  onToggle: (id: RootSuggestionId, checked: boolean) => void; disabled?: boolean;
}) {
  return <fieldset className="root-suggestions"><legend>选择要授权的常见规则目录</legend>
    <p>检查目录不会读取规则。仅勾选的目录会在配对后扫描。</p>
    {suggestions.map((suggestion) => <label className="root-suggestion" key={suggestion.id}>
      <input type="checkbox" checked={suggestion.available && selectedIds.includes(suggestion.id)} disabled={disabled || !suggestion.available}
        onChange={(event) => onToggle(suggestion.id, event.target.checked)} />
      <span><strong>{suggestionHostLabel(suggestion.host, suggestion.id)}</strong>
        <code>{suggestion.path}</code><span>{suggestion.purpose}</span><span className="suggestion-status">{suggestion.available ? "目录可用" : "目录不可用，无法选择"}</span></span>
    </label>)}
  </fieldset>;
}

export function suggestionHostLabel(host: string, suggestionId?: string): string {
  switch (host) {
    case "claude-code": return "Claude Code";
    case "codex": return suggestionId === "agent-skills" ? "Codex Skills" : "Codex";
    case "trae": return "Trae";
    case "workbuddy": return "WorkBuddy";
    case "deepseek-harness": return "DeepSeek Harness";
    default: return "其他工具";
  }
}

/** Restore cookie-backed authorization before loading rules after an app or browser restart. */
export async function restorePairedRules(api: ConnectorSessionClient): Promise<RuleSummary[]> {
  await api.restoreSession();
  return api.getRules();
}

export function sessionRestoreErrorMessage(error: unknown): string {
  if (error instanceof SessionRestoreError && error.reason === "unauthorized") {
    return "没有找到有效的本机授权会话 Cookie。若需恢复原授权，请重启 Connector，在 60 秒内输入 bootstrap token 并重新选中全部仍有效的原目录；若你刚配对过，请检查浏览器是否允许本机 Cookie。";
  }
  return "无法连接本机 Connector。请确认本地 Connector 正在运行后重试。";
}

export function createSessionRestoreLoader(api: ConnectorSessionClient, callbacks: {
  onRules: (rules: RuleSummary[]) => void;
  onError: (message: string) => void;
  onSettled: () => void;
}) {
  let generation = 0;
  return {
    invalidate() { generation++; },
    async restore(): Promise<void> {
      const request = ++generation;
      try {
        const rules = await restorePairedRules(api);
        if (request === generation) { callbacks.onRules(rules); callbacks.onError(""); }
      } catch (error) {
        if (request === generation) callbacks.onError(sessionRestoreErrorMessage(error));
      } finally {
        if (request === generation) callbacks.onSettled();
      }
    },
  };
}

export function SessionRestoreNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div className="session-restore-error" role="alert">
    <p className="pairing-error">{message}</p>
    <button className="pair-button" type="button" onClick={onRetry}>重试恢复</button>
    <p>也可以在下方手动重新配对。</p>
  </div>;
}

export function loadSyncRecords(api: ConnectorSessionClient): Promise<SyncRecord[]> {
  return api.getSyncRecords();
}

export async function loadRuleDetail(api: ConnectorSessionClient, id: string): Promise<RuleDetailState> {
  try { return { status: "ready", detail: await api.getRule(id) }; } catch { return { status: "error" }; }
}

/** Shared by initial detail reads and explicit reloads; selection cancels older reads. */
export function createRuleDetailLoader(api: ConnectorSessionClient) {
  let generation = 0;
  return {
    invalidate() { generation++; },
    async load(id: string, onDetail: (detail: RuleDetail) => void, onError?: () => void): Promise<void> {
      const request = ++generation;
      try {
        const detail = await api.getRule(id);
        if (request === generation) onDetail(detail);
      } catch (error) {
        if (request !== generation) return;
        if (onError) onError(); else throw error;
      }
    },
  };
}

/** One request generation for initial loading, retry and confirmation refresh. */
export function createSyncRecordsLoader(api: ConnectorSessionClient, onRecords: (records: SyncRecord[]) => void, onError: (message: string) => void) {
  let generation = 0;
  return {
    invalidate() { generation++; },
    async refresh(): Promise<void> {
      const request = ++generation;
      try {
        const records = await loadSyncRecords(api);
        if (request === generation) { onRecords(records); onError(""); }
      } catch {
        if (request === generation) onError("无法读取同步记录，请检查本地 Connector 后重试。");
      }
    },
  };
}

const formatLabel: Record<RuleFormat, string> = { skill: "SKILL.md", claude: "CLAUDE.md", agents: "AGENTS.md", "tool-rule": "宿主原生规则 Markdown" };
export function canConvertRule(format: RuleFormat): boolean { return format !== "tool-rule"; }
function ruleTemplate(format: WritableRuleFormat): string {
  if (format === "skill") return "---\nname: new-skill\ndescription: Describe this skill.\n---\n\n# Instructions\n\n";
  if (format === "claude") return "# Project instructions\n\n";
  return "# Agent instructions\n\n";
}

function targetPath(root: RuleRoot | undefined, relativeDirectory: string, format: WritableRuleFormat): string {
  if (root === undefined) return "";
  const directory = relativeDirectory === "." ? "" : relativeDirectory.replace(/[\\/]+/g, "/").replace(/^\/+|\/+$/g, "");
  return [root.path.replace(/[\\/]+$/g, ""), directory, formatLabel[format]].filter(Boolean).join(root.path.includes("\\") ? "\\" : "/");
}

export interface RulesLibraryPageProps { api: ConnectorSessionClient; }

function RuleDraftEditor({ format, value, onChange, disabled }: {
  format: RuleFormat; value: string; onChange: (value: string) => void; disabled: boolean;
}) {
  const [wrapLongLines, setWrapLongLines] = useState(true);
  const validation = validateRuleDraft(format, value);
  const size = validation.byteLength < 1024
    ? `${validation.byteLength} B`
    : `${(validation.byteLength / 1024).toFixed(1)} KiB`;
  return <div className="draft-editor">
    <div className="draft-editor-toolbar">
      <span>{validation.lineCount} 行 · {size} / 1 MiB</span>
      <label><input type="checkbox" checked={wrapLongLines} disabled={disabled} onChange={(event) => setWrapLongLines(event.target.checked)} />自动换行</label>
    </div>
    <textarea className={`rule-source draft-source ${wrapLongLines ? "wrap-lines" : "no-wrap"}`} value={value}
      onChange={(event) => onChange(event.target.value)} aria-label="规则正文编辑器" aria-describedby="draft-validation"
      disabled={disabled} wrap={wrapLongLines ? "soft" : "off"} spellCheck={false} />
    <div id="draft-validation" className="draft-validation" aria-live="polite">
      {validation.error ? <p className="draft-validation-error" role="alert">{validation.error}</p>
        : <p className="draft-validation-ok">正文大小符合保存限制。</p>}
      {validation.warning && <p className="draft-validation-warning">{validation.warning}</p>}
    </div>
  </div>;
}

export function RulesLibraryPage({ api }: RulesLibraryPageProps) {
  const [rules, setRules] = useState<RuleSummary[] | null>(null);
  const [filters, setFilters] = useState<RuleFilters>({ query: "", rootId: "all", format: "all" });
  const [bootstrapToken, setBootstrapToken] = useState("");
  const [rootInput, setRootInput] = useState("");
  const [pairing, setPairing] = useState(false);
  const [pairingError, setPairingError] = useState("");
  const [suggestions, setSuggestions] = useState<RuleRootSuggestion[]>([]);
  const [selectedSuggestionIds, setSelectedSuggestionIds] = useState<RootSuggestionId[]>([]);
  const [checkingSuggestions, setCheckingSuggestions] = useState(false);
  const [suggestionError, setSuggestionError] = useState("");
  const [restoringSession, setRestoringSession] = useState(true);
  const [restoreError, setRestoreError] = useState("");
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailState, setDetailState] = useState<RuleDetailState>({ status: "idle" });
  const [detailRequest, setDetailRequest] = useState(0);
  const [roots, setRoots] = useState<RuleRoot[]>(() => api.getRoots());
  const [rootManagementOpen, setRootManagementOpen] = useState(false);
  const [newRootPath, setNewRootPath] = useState("");
  const [rootManagementBusy, setRootManagementBusy] = useState(false);
  const [rootManagementError, setRootManagementError] = useState("");
  const [manualScan, setManualScan] = useState<ManualScanState>({ status: "idle", currentRootId: null, progressTargets: [], outcomes: [] });
  const scanInProgress = useRef(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [conflict, setConflict] = useState<RuleWriteConflict | null>(null);
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createRootId, setCreateRootId] = useState("");
  const [createDirectory, setCreateDirectory] = useState(".");
  const [createFormat, setCreateFormat] = useState<WritableRuleFormat>("agents");
  const [createContent, setCreateContent] = useState(() => ruleTemplate("agents"));
  const [createError, setCreateError] = useState("");
  const [syncOpen, setSyncOpen] = useState(false);
  const [lastSyncRecord, setLastSyncRecord] = useState<SyncRecord | null>(null);
  const [syncRecords, setSyncRecords] = useState<SyncRecord[] | null>(null);
  const [syncRecordsError, setSyncRecordsError] = useState("");
  const detailLoader = useMemo(() => createRuleDetailLoader(api), [api]);
  const syncRecordsLoader = useMemo(() => createSyncRecordsLoader(api, setSyncRecords, setSyncRecordsError), [api]);

  useEffect(() => {
    if (selectedId === null || rules === null) { setDetailState({ status: "idle" }); return () => detailLoader.invalidate(); }
    setDetailState({ status: "loading" });
    void detailLoader.load(selectedId, (detail) => setDetailState({ status: "ready", detail }), () => setDetailState({ status: "error" }));
    return () => detailLoader.invalidate();
  }, [detailLoader, detailRequest, rules, selectedId]);

  useEffect(() => {
    const loader = createSessionRestoreLoader(api, {
      onRules: (restored) => { setRules(restored); setRoots(api.getRoots()); },
      onError: setRestoreError,
      onSettled: () => setRestoringSession(false),
    });
    setRestoringSession(true);
    setRestoreError("");
    void loader.restore();
    return () => loader.invalidate();
  }, [api, restoreAttempt]);

  const paired = rules !== null;
  useEffect(() => {
    if (!paired) { syncRecordsLoader.invalidate(); setSyncRecords(null); return; }
    setSyncRecordsError("");
    void syncRecordsLoader.refresh();
    return () => syncRecordsLoader.invalidate();
  }, [syncRecordsLoader, paired]);

  function refreshSyncRecords() {
    void syncRecordsLoader.refresh();
  }

  const visibleRules = useMemo(() => filterRules(rules ?? [], filters), [rules, filters]);
  const availableRoots = useMemo(() => roots.filter((root) => root.availability !== "unavailable"), [roots]);
  const rootIds = useMemo(() => availableRoots.map((root) => root.id).sort(), [availableRoots]);
  const draftValidation = detailState.status === "ready" ? validateRuleDraft(detailState.detail.format, draft) : null;

  async function pair() {
    if (pairing || checkingSuggestions || !canPairRules(bootstrapToken, rootInput, selectedSuggestionIds)) return;
    const roots = manualRootPaths(rootInput);
    syncRecordsLoader.invalidate();
    detailLoader.invalidate();
    setPairing(true); setPairingError(""); setRules(null); setSelectedId(null); setSyncOpen(false); setLastSyncRecord(null); setSyncRecords(null); setSyncRecordsError("");
    setManualScan({ status: "idle", currentRootId: null, progressTargets: [], outcomes: [] });
    setRestoreError("");
    try { setRules(await pairAndLoadRules(api, bootstrapToken.trim(), roots, selectedSuggestionIds)); setRoots(api.getRoots()); setBootstrapToken(""); setRestoreError(""); } catch (error) { setPairingError(pairingErrorMessage(error)); } finally { setPairing(false); }
  }

  async function checkSuggestions() {
    if (bootstrapToken.trim() === "" || checkingSuggestions || pairing) return;
    setCheckingSuggestions(true); setSuggestionError("");
    try { setSuggestions(await api.getRootSuggestions(bootstrapToken.trim())); setSelectedSuggestionIds([]); }
    catch { setSuggestionError("无法检查常见规则目录。请确认 token 与本地 Connector，再点击检查按钮重试。"); }
    finally { setCheckingSuggestions(false); }
  }

  async function addAuthorizedRoot() {
    if (rootManagementBusy || manualScan.status === "scanning" || newRootPath.trim() === "") return;
    setRootManagementBusy(true);
    setRootManagementError("");
    try {
      const result = await api.addRoot(newRootPath.trim());
      setRoots(api.getRoots());
      setRules((current) => [
        ...(current ?? []).filter((rule) => rule.rootId !== result.root.id),
        ...result.rules,
      ].sort((a, b) => a.title.localeCompare(b.title) || a.relativePath.localeCompare(b.relativePath)));
      setNewRootPath("");
      setManualScan((current) => ({
        ...current,
        status: "complete",
        currentRootId: null,
        outcomes: [...current.outcomes.filter((item) => item.rootId !== result.root.id), {
          rootId: result.root.id,
          rootPath: result.root.path,
          scannedAt: new Date().toISOString(),
          ruleCount: result.rules.length,
          issues: result.issues,
        }],
      }));
    } catch (error) {
      setRootManagementError(error instanceof SyncRequestError
        ? error.message
        : error instanceof ConnectorUnavailableError
          ? "无法连接本地 Connector，请重试。"
          : "添加目录失败，请检查路径并重试。");
    } finally { setRootManagementBusy(false); }
  }

  async function revokeAuthorizedRoot(root: RuleRoot) {
    if (rootManagementBusy || manualScan.status === "scanning") return;
    const selectedRule = rules?.find((rule) => rule.id === selectedId);
    const hasDraft = editing && selectedRule?.rootId === root.id && detailState.status === "ready"
      && draft !== detailState.detail.content;
    const confirmation = hasDraft
      ? `撤销授权不会删除目录或文件，但会关闭当前编辑并丢弃未保存草稿。仍要撤销「${root.path}」吗？`
      : `撤销对「${root.path}」的授权？磁盘目录和文件不会被删除。`;
    if (!window.confirm(confirmation)) return;
    setRootManagementBusy(true);
    setRootManagementError("");
    try {
      await api.revokeRoot(root.id);
      setRoots(api.getRoots());
      setRules((current) => (current ?? []).filter((rule) => rule.rootId !== root.id));
      setManualScan((current) => ({ ...current, outcomes: current.outcomes.filter((item) => item.rootId !== root.id) }));
      if (filters.rootId === root.id) setFilters((current) => ({ ...current, rootId: "all" }));
      if (selectedRule?.rootId === root.id) {
        detailLoader.invalidate();
        setSelectedId(null);
        setDetailState({ status: "idle" });
        setEditing(false);
        setDraft("");
        setConflict(null);
      }
      setLastSyncRecord((record) => record !== null && (record.source.rootId === root.id || record.target.rootId === root.id) ? null : record);
      void syncRecordsLoader.refresh();
    } catch (error) {
      setRootManagementError(error instanceof SyncRequestError
        ? error.message
        : error instanceof ConnectorUnavailableError
          ? "无法连接本地 Connector，请重试。"
          : "撤销授权失败，请重试。");
    } finally { setRootManagementBusy(false); }
  }

  async function rescanRules() {
    if (rules === null || scanInProgress.current) return;
    const targets = filters.rootId === "all" ? availableRoots : availableRoots.filter((root) => root.id === filters.rootId);
    if (targets.length === 0) return;
    scanInProgress.current = true;
    setManualScan((current) => ({ ...current, status: "scanning", currentRootId: targets[0]!.id, progressTargets: createScanTargets(targets) }));
    for (const root of targets) {
      setManualScan((current) => ({ ...current, status: "scanning", currentRootId: root.id,
        progressTargets: markScanTarget(current.progressTargets, root.id, "scanning") }));
      try {
        const result = await api.scanRoot(root.id);
        setRules((current) => [
          ...(current ?? []).filter((rule) => rule.rootId !== root.id),
          ...result.rules,
        ].sort((a, b) => a.title.localeCompare(b.title) || a.relativePath.localeCompare(b.relativePath)));
        const outcome: RootScanOutcome = {
          rootId: root.id,
          rootPath: root.path,
          scannedAt: new Date().toISOString(),
          ruleCount: result.rules.length,
          issues: result.issues,
        };
        setManualScan((current) => ({
          ...current,
          progressTargets: markScanTarget(current.progressTargets, root.id, result.issues.length > 0 ? "partial" : "complete"),
          outcomes: [...current.outcomes.filter((item) => item.rootId !== root.id), outcome],
        }));
      } catch (error) {
        const outcome: RootScanOutcome = {
          rootId: root.id,
          rootPath: root.path,
          scannedAt: new Date().toISOString(),
          ruleCount: null,
          issues: [],
          error: error instanceof SyncRequestError
            ? error.message
            : error instanceof ConnectorUnavailableError
              ? "无法连接本地 Connector。"
              : "扫描失败，请重试。",
        };
        setManualScan((current) => ({
          ...current,
          progressTargets: markScanTarget(current.progressTargets, root.id, "failed"),
          outcomes: [...current.outcomes.filter((item) => item.rootId !== root.id), outcome],
        }));
      }
    }
    setManualScan((current) => ({ ...current, status: "complete", currentRootId: null }));
    scanInProgress.current = false;
  }

  function selectRule(id: string) {
    if (id === selectedId) return;
    if (editing && detailState.status === "ready" && draft !== detailState.detail.content
      && !window.confirm("当前有未保存的草稿。切换规则会丢弃草稿，仍要继续吗？")) return;
    detailLoader.invalidate();
    setSelectedId(id);
    setSyncOpen(false);
    setLastSyncRecord(null);
    setEditing(false);
    setConflict(null);
    setSaveError("");
    setCopiedDraft(false);
  }

  function beginEdit(detail: RuleDetail) {
    setDraft(detail.content);
    setSaveError("");
    setConflict(null);
    setEditing(true);
  }

  async function saveDraft(detail: RuleDetail) {
    if (draft === detail.content || saving || validateRuleDraft(detail.format, draft).error !== null) return;
    setSaving(true);
    setSaveError("");
    setConflict(null);
    try {
      const saved = await api.updateRule(detail.id, { content: draft, baseVersion: detail.contentVersion });
      setDetailState({ status: "ready", detail: saved });
      setDraft(saved.content);
      const { content: _content, ...summary } = saved;
      setRules((current) => current?.map((rule) => rule.id === saved.id ? summary : rule) ?? null);
      setEditing(false);
    } catch (error) {
      if (error instanceof RuleWriteConflictError) setConflict(error.current);
      else setSaveError(error instanceof RuleWriteRequestError ? `${error.message} 草稿仍保留。` : error instanceof ConnectorUnavailableError ? "保存失败，草稿仍保留在此页面。请确认连接器后重试。" : "保存失败，草稿仍保留在此页面。请重试。");
    } finally { setSaving(false); }
  }

  async function reloadDiskContent() {
    if (selectedId === null) return;
    await detailLoader.load(selectedId, (detail) => {
      setDetailState({ status: "ready", detail });
      setDraft(detail.content);
      setConflict(null);
      setSaveError("");
    }, () => setSaveError("无法重新读取磁盘内容；当前草稿仍保留。"));
  }

  async function reloadSourceForSync() {
    if (selectedId === null) throw new Error("未选中源规则");
    await detailLoader.load(selectedId, (detail) => setDetailState({ status: "ready", detail }));
  }

  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(draft);
      setCopiedDraft(true);
      window.setTimeout(() => setCopiedDraft(false), 1800);
    } catch { setSaveError("无法访问剪贴板；请手动复制草稿。"); }
  }

  async function createRule() {
    if (editing && detailState.status === "ready" && draft !== detailState.detail.content
      && !window.confirm("当前有未保存的草稿。创建后打开新规则会离开该草稿，仍要继续吗？")) return;
    const request: CreateRuleRequest = {
      rootId: createRootId,
      relativeDirectory: createDirectory,
      format: createFormat,
      content: createContent,
    };
    setCreating(true);
    setCreateError("");
    try {
      const created = await api.createRule(request);
      const { content: _content, ...summary } = created;
      setRules((current) => [...(current ?? []), summary].sort((a, b) => a.title.localeCompare(b.title) || a.relativePath.localeCompare(b.relativePath)));
      detailLoader.invalidate();
      setSelectedId(created.id);
      setSyncOpen(false);
      setDetailState({ status: "ready", detail: created });
      setDraft(created.content);
      setEditing(true);
      setConflict(null);
      setCreateOpen(false);
      setCreateDirectory(".");
      setCreateFormat("agents");
      setCreateContent(ruleTemplate("agents"));
    } catch (error) {
      setCreateError(error instanceof RuleWriteRequestError
        ? error.message
        : error instanceof ConnectorUnavailableError
          ? "创建失败。请确认本地连接器并重试；现有文件不会被覆盖。"
          : "创建失败。请检查相对目录和目标文件；现有文件不会被覆盖。");
    } finally { setCreating(false); }
  }

  return <section className="rules-library" aria-labelledby="rules-title">
    <header className="workspace-header"><div><p className="breadcrumbs">规则库 <span>/</span> 本地规则</p><h1 id="rules-title">多工具规则库</h1><p className="subtitle">查看、编辑并显式保存授权目录中的规则文件。保存成功表示源文件已写入，不代表目标工具已加载。</p></div><div className="scope-stamp"><span>范围</span><strong>本地 · 显式写入</strong></div></header>
    {rules === null && restoringSession && <div className="state-panel loading"><span className="pulse" aria-hidden="true" /><div><p className="eyebrow">SESSION</p><h2>正在恢复已配对会话</h2><p>若会话仍有效，将直接恢复规则索引。</p></div></div>}
    {rules === null && !restoringSession && <section className="pairing-panel" aria-labelledby="pairing-title">
      <p className="eyebrow">SESSION PAIRING</p><h2 id="pairing-title">配对本次规则会话</h2>
      {restoreError && <SessionRestoreNotice message={restoreError} onRetry={() => setRestoreAttempt((attempt) => attempt + 1)} />}
      <p>输入一次性 bootstrap token，选择常见规则目录或手动输入本地根目录。连接器使用本机 HttpOnly 会话 Cookie 保存授权，刷新页面或重启浏览器后会尝试恢复。</p>
      <label>Bootstrap token<input type="password" autoComplete="off" value={bootstrapToken} disabled={pairing || checkingSuggestions}
        onChange={(event) => { setBootstrapToken(event.target.value); setSuggestions([]); setSelectedSuggestionIds([]); setSuggestionError(""); setPairingError(""); }} /></label>
      <button className="pair-button" type="button" disabled={pairing || checkingSuggestions || bootstrapToken.trim() === ""} onClick={() => void checkSuggestions()}>{checkingSuggestions ? "正在检查…" : "检查常见规则目录"}</button>
      {suggestionError && <p className="pairing-error" role="alert">{suggestionError}</p>}
      {suggestions.length > 0 && <PairingRootSuggestions suggestions={suggestions} selectedIds={selectedSuggestionIds} disabled={pairing || checkingSuggestions}
        onToggle={(id, checked) => setSelectedSuggestionIds((current) => checked ? [...new Set([...current, id])] : current.filter((selected) => selected !== id))} />}
      <label>规则根目录<textarea value={rootInput} disabled={pairing} onChange={(event) => setRootInput(event.target.value)} placeholder="每行一个本地绝对路径" /></label>
      {pairingError && <p className="pairing-error" role="alert">{pairingError}</p>}
      <button className="pair-button" type="button" disabled={pairing || checkingSuggestions || !canPairRules(bootstrapToken, rootInput, selectedSuggestionIds)} onClick={() => void pair()}>{pairing ? "正在配对…" : "配对并读取规则"}</button>
    </section>}
      {rules !== null && <><div className="rule-toolbar"><div className="rule-filters" aria-label="规则筛选"><label>关键词<input value={filters.query} onChange={(event) => setFilters((value) => ({ ...value, query: event.target.value }))} placeholder="标题、摘要或路径" /></label><label>根目录<select value={filters.rootId} onChange={(event) => setFilters((value) => ({ ...value, rootId: event.target.value }))}><option value="all">全部根目录</option>{rootIds.map((rootId) => <option key={rootId} value={rootId}>{roots.find((root) => root.id === rootId)?.path ?? rootId}</option>)}</select></label><label>格式<select value={filters.format} onChange={(event) => setFilters((value) => ({ ...value, format: event.target.value as RuleFilters["format"] }))}><option value="all">全部格式</option>{(Object.keys(formatLabel) as RuleFormat[]).map((format) => <option key={format} value={format}>{formatLabel[format]}</option>)}</select></label></div><div className="rule-toolbar-actions"><button className="secondary-action" type="button" disabled={manualScan.status === "scanning" || availableRoots.length === 0} onClick={() => void rescanRules()}>{manualScan.status === "scanning" ? "正在扫描…" : filters.rootId === "all" ? "重新扫描全部根目录" : "重新扫描此目录"}</button><button className="secondary-action" type="button" aria-expanded={rootManagementOpen} onClick={() => { setRootManagementOpen((open) => !open); setRootManagementError(""); }}>管理授权目录</button><button className="primary-action" type="button" onClick={() => { setCreateRootId(availableRoots[0]?.id ?? ""); setCreateOpen(true); setCreateError(""); }}>新建规则</button></div></div>
      {rootManagementOpen && <section className="root-management" aria-labelledby="root-management-title"><div><p className="eyebrow">AUTHORIZED DIRECTORIES</p><h2 id="root-management-title">已授权目录</h2><p>添加目录后会立即扫描。撤销只会解除 SkillStudio 的访问授权，不会删除磁盘目录或规则文件。</p></div><ul>{roots.map((root) => <li key={root.id}><div><strong>{root.path}</strong><span className={root.availability === "unavailable" ? "unavailable-root" : "available-root"}>{root.availability === "unavailable" ? "暂不可访问" : "可访问"}</span></div><button className="secondary-action" type="button" disabled={rootManagementBusy || manualScan.status === "scanning"} onClick={() => void revokeAuthorizedRoot(root)}>{rootManagementBusy ? "处理中…" : "撤销授权"}</button></li>)}</ul>{roots.length === 0 && <p className="empty-rules">当前没有已授权目录。添加一个绝对路径即可开始扫描。</p>}<div className="root-management-add"><label>添加本地目录<input value={newRootPath} disabled={rootManagementBusy || manualScan.status === "scanning"} onChange={(event) => setNewRootPath(event.target.value)} placeholder="输入本地绝对路径" /></label><button className="primary-action" type="button" disabled={rootManagementBusy || manualScan.status === "scanning" || newRootPath.trim() === ""} onClick={() => void addAuthorizedRoot()}>{rootManagementBusy ? "正在添加并扫描…" : "添加并扫描"}</button></div>{rootManagementError && <p className="write-error" role="alert">{rootManagementError}</p>}</section>}
      <section className="root-scan-status" aria-label="目录扫描状态" aria-live="polite" aria-busy={manualScan.status === "scanning"}>
        {manualScan.status === "idle" && <p>重新扫描可发现授权目录中的外部新增、删除或修改。扫描只读取已授权目录。</p>}
        {manualScan.status === "scanning" && <><p>目录进度：{scanProgressLabel(manualScan.progressTargets)} · 正在扫描：{roots.find((root) => root.id === manualScan.currentRootId)?.path ?? "授权目录"}</p><ul className="root-scan-progress" aria-label="扫描目录进度">{manualScan.progressTargets.map((target) => <li key={target.rootId} className={`scan-progress-${target.status}`}><strong>{target.rootPath}</strong><span>{scanTargetStatusLabel(target.status)}</span></li>)}</ul></>}
        {manualScan.status === "complete" && manualScan.outcomes.length === 0 && <p>没有可用的扫描结果。</p>}
        {manualScan.outcomes.length > 0 && <ul>{manualScan.outcomes.map((outcome) => <li key={outcome.rootId} className={`root-scan-outcome${outcome.error ? " failed" : outcome.issues.length > 0 ? " has-issues" : ""}`}>
          <div className="root-scan-summary"><strong>{outcome.rootPath}</strong><span>{outcome.error ? "扫描失败，列表可能已过期" : outcome.issues.length > 0 ? `扫描完成，部分结果（${outcome.issues.length} 个问题）` : "扫描完成"}</span></div>
          <p>{new Date(outcome.scannedAt).toLocaleString()} · {outcome.error ? outcome.error : `发现 ${outcome.ruleCount} 条规则`}</p>
          {outcome.issues.length > 0 && <ul className="root-scan-issues">{outcome.issues.slice(0, 20).map((issue, index) => <li key={`${issue.code}-${issue.relativePath ?? ""}-${index}`}>{issue.relativePath ? `${issue.relativePath}：` : ""}{issue.message}</li>)}{outcome.issues.length > 20 && <li>另有 {outcome.issues.length - 20} 个问题未展开。</li>}</ul>}
        </li>)}</ul>}
      </section>
      {createOpen && <section className="create-panel" aria-labelledby="create-rule-title"><div className="create-panel-heading"><div><p className="eyebrow">NEW RULE FILE</p><h2 id="create-rule-title">新建规则</h2></div><button className="secondary-action" type="button" onClick={() => setCreateOpen(false)}>取消</button></div><div className="create-fields"><label>授权根目录<select value={createRootId} onChange={(event) => setCreateRootId(event.target.value)}>{availableRoots.map((root) => <option key={root.id} value={root.id}>{root.path}</option>)}</select></label><label>相对目录<input value={createDirectory} onChange={(event) => setCreateDirectory(event.target.value)} placeholder=". 或例如 .agents/skills/review" /></label><label>格式<select value={createFormat} onChange={(event) => { const format = event.target.value as WritableRuleFormat; setCreateFormat(format); setCreateContent(ruleTemplate(format)); }}><option value="agents">AGENTS.md</option><option value="claude">CLAUDE.md</option><option value="skill">SKILL.md</option></select></label></div><p className="target-preview"><span>将创建</span><code>{targetPath(availableRoots.find((root) => root.id === createRootId), createDirectory, createFormat)}</code></p><label className="content-field">初始内容<textarea className="rule-source create-source" value={createContent} onChange={(event) => setCreateContent(event.target.value)} /></label>{createError && <p className="write-error" role="alert">{createError}</p>}<button className="primary-action" type="button" disabled={creating || availableRoots.length === 0 || createRootId === ""} onClick={() => void createRule()}>{creating ? "正在创建…" : "确认创建"}</button></section>}
      {lastSyncRecord && <p className="sync-outcome" role="status">{syncOutcomeLabel(lastSyncRecord.status)}</p>}
      <div className="rules-layout"><div className="rule-list" aria-live="polite"><p className="rule-count">{visibleRules.length} 条规则</p>{visibleRules.length === 0 && <p className="empty-rules">没有匹配的规则。</p>}{visibleRules.map((rule) => <button key={rule.id} type="button" className={`rule-item ${selectedId === rule.id ? "selected" : ""}`} onClick={() => selectRule(rule.id)}><span className="rule-item-top"><strong>{rule.title}</strong><span className={`rule-status ${rule.toolStatus}`}>{ruleStatusLabel(rule.toolStatus)}</span></span><span className="rule-path">{rule.relativePath}</span><span className="rule-summary">{rule.summary}</span><span className="rule-tags"><span>{formatLabel[rule.format]}</span><span>根：{roots.find((root) => root.id === rule.rootId)?.path ?? rule.rootId}</span><span>指纹：{rule.contentVersion}</span></span></button>)}</div>
        <aside className="rule-detail" aria-label="规则详情">{detailState.status === "idle" && <div className="detail-empty"><p className="eyebrow">DETAIL</p><h2>选择一条规则</h2><p>选择文件查看原文，按需进入编辑并显式保存。</p></div>}{detailState.status === "loading" && <div className="detail-empty"><p className="eyebrow">DETAIL</p><h2>正在读取原文</h2><p>尚未对文件作出更改。</p></div>}{detailState.status === "error" && <div className="detail-empty"><p className="eyebrow">DETAIL UNAVAILABLE</p><h2>无法读取规则原文</h2><p>会话可能已过期，或规则已不可用。</p><button className="retry-button" type="button" onClick={() => setDetailRequest((value) => value + 1)}>重新读取</button></div>}{detailState.status === "ready" && <><div className="detail-title-row"><div><p className="eyebrow">{editing ? "EDIT SOURCE" : "LOCAL SOURCE"}</p><h2>{detailState.detail.title}</h2></div>{editing ? <div className="detail-actions"><button className="secondary-action" type="button" disabled={saving} onClick={() => { setEditing(false); setDraft(detailState.detail.content); setConflict(null); setSaveError(""); }}>取消编辑</button><button className="primary-action" type="button" disabled={saving || conflict !== null || draft === detailState.detail.content || draftValidation === null || draftValidation.error !== null} onClick={() => void saveDraft(detailState.detail)}>{saving ? "正在保存…" : "保存"}</button></div> : <div className="detail-actions"><button className="secondary-action" type="button" onClick={() => beginEdit(detailState.detail)}>编辑</button>{canConvertRule(detailState.detail.format) && <button className="secondary-action" type="button" onClick={() => setSyncOpen(true)}>转换 / 同步</button>}</div>}</div><dl className="rule-metadata"><dt>格式</dt><dd>{formatLabel[detailState.detail.format]}</dd><dt>路径</dt><dd>{detailState.detail.relativePath}</dd><dt>根目录</dt><dd>{roots.find((root) => root.id === detailState.detail.rootId)?.path ?? detailState.detail.rootId}</dd><dt>指纹</dt><dd>{detailState.detail.contentVersion}</dd><dt>工具状态</dt><dd>{ruleStatusLabel(detailState.detail.toolStatus)}</dd></dl>{editing ? <><RuleDraftEditor format={detailState.detail.format} value={draft} disabled={saving} onChange={(value) => { setDraft(value); setSaveError(""); }} /><p className="draft-status">{draft === detailState.detail.content ? "没有未保存的修改" : "草稿尚未保存"}</p>{conflict && <section className="conflict-panel" role="alert"><h3>磁盘文件已变化</h3><p>保存时发现文件版本已更新。你的草稿仍保留；可重新载入磁盘内容，或复制草稿后自行处理。</p><div className="detail-actions"><button className="secondary-action" type="button" onClick={() => void reloadDiskContent()}>重新载入磁盘内容</button><button className="secondary-action" type="button" onClick={() => void copyDraft()}>{copiedDraft ? "已复制草稿" : "复制草稿"}</button></div><p className="disk-version">磁盘版本：{conflict.contentVersion}</p></section>}{saveError && <p className="write-error" role="alert">{saveError}</p>}</> : <textarea className="rule-source" value={detailState.detail.content} readOnly aria-label={`${detailState.detail.title} 原文`} />}{syncOpen && !editing && <SyncPreviewPanel key={detailState.detail.id} api={api} source={detailState.detail} roots={availableRoots} onCancel={() => setSyncOpen(false)} onComplete={(record) => { setLastSyncRecord(record); setSyncOpen(false); void api.getRules().then(setRules, () => undefined); }} onReloadSource={reloadSourceForSync} onConfirmSettled={refreshSyncRecords} />}</>}</aside>
      </div>
      {syncRecordsError && <div><p className="write-error" role="alert">{syncRecordsError}</p><button className="retry-button" type="button" onClick={refreshSyncRecords}>重试读取同步记录</button></div>}
      {syncRecords && <SyncRecordsView records={syncRecords} />}</>}
  </section>;
}
