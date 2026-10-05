import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import type { ConnectorSessionClient } from "../apps/web/src/api/client.js";
import { createConnectorSessionClient } from "../apps/web/src/api/client.js";
import { SessionRestoreError, SyncRequestError } from "../apps/web/src/api/client.js";
import type { RuleDetail, RuleSummary, SyncPreview, SyncRecord } from "@skillstudio/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as syncPanel from "../apps/web/src/features/sync/SyncPreviewPanel.js";
import { createConnectorServer } from "../apps/connector/src/http/server.js";
import * as library from "../apps/web/src/features/rules/RulesLibraryPage.js";

const rules: RuleSummary[] = [
  {
    schemaVersion: "2026-09-10",
    id: "skill-rule",
    rootId: "workspace-a",
    relativePath: "skills/review/SKILL.md",
    fileName: "SKILL.md",
    format: "skill",
    title: "Review playbook",
    summary: "Keep changes narrow.",
    contentVersion: "sha256:review",
    toolStatus: "known_path",
  },
  {
    schemaVersion: "2026-09-10",
    id: "agents-rule",
    rootId: "workspace-b",
    relativePath: "AGENTS.md",
    fileName: "AGENTS.md",
    format: "agents",
    title: "Agent instructions",
    summary: "Coordinate the implementation.",
    contentVersion: "sha256:agents",
    toolStatus: "generic",
  },
];

function cookieAwareFetch(fetchImpl: typeof fetch): typeof fetch {
  let cookie = "";
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set("Cookie", cookie);
    const response = await fetchImpl(input, { ...init, headers });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";", 1)[0]!;
    return response;
  };
}

const rootSuggestions = [
  { schemaVersion: "2026-09-10", id: "claude-config", host: "claude-code", path: "/home/.claude", purpose: "Claude rules", available: true },
  { schemaVersion: "2026-09-10", id: "codex-config", host: "codex", path: "/home/.codex", purpose: "Codex instructions", available: true },
  { schemaVersion: "2026-09-10", id: "agent-skills", host: "codex", path: "/home/.agents", purpose: "Codex skills", available: false },
] satisfies import("@skillstudio/contracts").RuleRootSuggestion[];

test("test_pairing_root_suggestions_start_unselected", () => {
  const markup = renderToStaticMarkup(createElement(library.PairingRootSuggestions, { suggestions: rootSuggestions, selectedIds: [], onToggle: () => undefined }));
  assert.equal((markup.match(/type="checkbox"/g) ?? []).length, 3);
  assert.doesNotMatch(markup, /checked=""/);
  assert.equal((markup.match(/disabled=""/g) ?? []).length, 1);
  assert.match(markup, /Claude Code/);
  assert.match(markup, /Codex/);
  assert.match(markup, /目录不可用/);
  assert.match(markup, /\/home\/\.claude/);
  const selected = renderToStaticMarkup(createElement(library.PairingRootSuggestions, { suggestions: rootSuggestions, selectedIds: ["codex-config"], onToggle: () => undefined }));
  assert.equal((selected.match(/checked=""/g) ?? []).length, 1);
});

test("test_pairing_registers_only_selected_roots", async () => {
  let submitted: unknown;
  const api = { bootstrap: async (...args: unknown[]) => { submitted = args; return []; }, getRules: async () => rules } as unknown as ConnectorSessionClient;
  await library.pairAndLoadRules(api, "token", ["/project"], ["codex-config"]);
  assert.deepEqual(submitted, ["token", ["/project"], ["codex-config"]]);
  assert.equal(library.canPairRules("token", "", ["codex-config"]), true);
  assert.equal(library.canPairRules("token", "", []), false);
  assert.equal(library.canPairRules(" ", "/project", []), false);
  await library.pairAndLoadRules(api, "token", [], ["codex-config"]);
  assert.deepEqual(submitted, ["token", [], ["codex-config"]]);
});

test("test_pairing_surfaces_overlapping_root_error", async () => {
  const api = createConnectorSessionClient(async () => Response.json({ code: "INVALID_REQUEST", message: "授权目录重复或相互包含，请选择父目录或子目录中的一个" }, { status: 400 }), "");
  await assert.rejects(library.pairAndLoadRules(api, "token", ["/home"], ["codex-config"]), (error) => {
    assert.match(library.pairingErrorMessage(error), /父目录或子目录/);
    return true;
  });
});

test("filterRules combines keyword, root, and format without inspecting document content", () => {
  const filterRules = (library as Record<string, unknown>).filterRules;
  assert.equal(typeof filterRules, "function", "expected filterRules to be exported");

  const result = (filterRules as (items: RuleSummary[], filters: { query: string; rootId: string; format: "all" | RuleSummary["format"] }) => RuleSummary[])(
    rules,
    { query: "review", rootId: "workspace-a", format: "skill" },
  );

  assert.deepEqual(result.map((rule) => rule.id), ["skill-rule"]);
  assert.deepEqual(
    (filterRules as (items: RuleSummary[], filters: { query: string; rootId: string; format: "all" | RuleSummary["format"] }) => RuleSummary[])(
      rules,
      { query: "implementation", rootId: "all", format: "all" },
    ).map((rule) => rule.id),
    ["agents-rule"],
  );
});

test("ruleStatusLabel describes known paths without claiming a rule is loaded", () => {
  const ruleStatusLabel = (library as Record<string, unknown>).ruleStatusLabel;
  assert.equal(typeof ruleStatusLabel, "function", "expected ruleStatusLabel to be exported");

  const label = ruleStatusLabel as (status: RuleSummary["toolStatus"]) => string;
  assert.equal(label("known_path"), "已知工具路径");
  assert.doesNotMatch(label("known_path"), /加载|loaded/i);
  assert.equal(label("generic"), "通用规则文件");
  assert.equal(label("unknown"), "工具归属待确认");
});

test("pairAndLoadRules bootstraps a cookie session before loading rules", async () => {
  const pairAndLoadRules = (library as Record<string, unknown>).pairAndLoadRules;
  assert.equal(typeof pairAndLoadRules, "function", "expected paired rule loading helper to be exported");
  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-rules-page-"));
  await writeFile(path.join(root, "AGENTS.md"), "# Paired rules\n", "utf8");
  const connector = createConnectorServer({ port: 0, bootstrapToken: "pair-token" });
  const port = await connector.listen();
  try {
    const api = createConnectorSessionClient(cookieAwareFetch(fetch), `http://127.0.0.1:${port}`);
    const listed = await (pairAndLoadRules as (client: ConnectorSessionClient, token: string, roots: string[]) => Promise<RuleSummary[]>)(api, "pair-token", [root]);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.fileName, "AGENTS.md");
  } finally {
    await connector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("restores paired rules and sync history into a fresh client through the session cookie", async () => {
  const restorePairedRules = (library as Record<string, unknown>).restorePairedRules;
  assert.equal(typeof restorePairedRules, "function", "expected cookie-backed session restore helper to be exported");
  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-rules-return-"));
  await writeFile(path.join(root, "CLAUDE.md"), "# Return to rules\n", "utf8");
  const connector = createConnectorServer({ port: 0, bootstrapToken: "return-token" });
  const port = await connector.listen();
  try {
    const fetcher = cookieAwareFetch(fetch);
    const pairedApi = createConnectorSessionClient(fetcher, `http://127.0.0.1:${port}`);
    await pairedApi.bootstrap("return-token", [root]);
    const refreshedApi = createConnectorSessionClient(fetcher, `http://127.0.0.1:${port}`);
    const restored = await (restorePairedRules as (client: ConnectorSessionClient) => Promise<RuleSummary[]>)(refreshedApi);
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.fileName, "CLAUDE.md");
    assert.ok(refreshedApi.getRoots().length > 0);
    const preview = await refreshedApi.createSyncPreview({ sourceRuleId: restored[0]!.id, sourceVersion: restored[0]!.contentVersion,
      targetRootId: refreshedApi.getRoots()[0]!.id, targetDirectory: "history-check", targetFormat: "agents" });
    const saved = await refreshedApi.confirmSync(preview.previewId);
    const afterRefresh = createConnectorSessionClient(fetcher, `http://127.0.0.1:${port}`);
    await afterRefresh.restoreSession();
    assert.deepEqual(await afterRefresh.getSyncRecords(), [saved]);
  } finally {
    await connector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("restorePairedRules restores the session before requesting rules", async () => {
  const restorePairedRules = (library as Record<string, unknown>).restorePairedRules as (client: ConnectorSessionClient) => Promise<RuleSummary[]>;
  const calls: string[] = [];
  const api = { restoreSession: async () => { calls.push("session"); return []; },
    getRules: async () => { calls.push("rules"); return rules; } } as unknown as ConnectorSessionClient;
  assert.deepEqual(await restorePairedRules(api), rules);
  assert.deepEqual(calls, ["session", "rules"]);
});

test("session restore failures explain whether to re-pair or check the Connector", () => {
  const message = (library as Record<string, unknown>).sessionRestoreErrorMessage as (error: unknown) => string;
  const unauthorized = message(new SessionRestoreError("unauthorized"));
  assert.match(unauthorized, /重启 Connector/);
  assert.match(unauthorized, /60 秒/);
  assert.match(unauthorized, /全部仍有效的原目录/);
  const unavailable = message(new SessionRestoreError("unavailable"));
  assert.match(unavailable, /Connector.*重试/);
  assert.doesNotMatch(unavailable, /重新配对/);
});

test("restore failure notice offers retry and keeps the manual re-pair route visible", () => {
  const Notice = (library as Record<string, unknown>).SessionRestoreNotice as Parameters<typeof createElement>[0];
  let retries = 0;
  const props = { message: "恢复失败，请重新配对", onRetry: () => { retries++; } };
  const markup = renderToStaticMarkup(createElement(Notice, props));
  assert.match(markup, /role="alert"/);
  assert.match(markup, /重试恢复/);
  assert.match(markup, /下方手动重新配对/);
  const renderNotice = (library as Record<string, unknown>).SessionRestoreNotice as (props: typeof props) => { props: { children: Array<{ props: { onClick?: () => void } }> } };
  renderNotice(props).props.children[1]!.props.onClick?.();
  assert.equal(retries, 1);
});

test("a newer session restore retry invalidates stale results from an older attempt", async () => {
  const createLoader = (library as Record<string, unknown>).createSessionRestoreLoader as (api: ConnectorSessionClient, callbacks: {
    onRules: (value: RuleSummary[]) => void; onError: (value: string) => void; onSettled: () => void;
  }) => { restore(): Promise<void>; invalidate(): void };
  const resolvers: Array<() => void> = [];
  const api = { restoreSession: () => new Promise<void>((resolve) => resolvers.push(resolve)),
    getRoots: () => [], getRules: async () => rules } as unknown as ConnectorSessionClient;
  let shown: RuleSummary[] = [];
  const errors: string[] = [];
  let settled = 0;
  const loader = createLoader(api, { onRules: (value) => { shown = value; }, onError: (value) => errors.push(value), onSettled: () => { settled++; } });
  const older = loader.restore();
  const latest = loader.restore();
  resolvers[0]!();
  await older;
  assert.deepEqual(shown, []);
  assert.deepEqual(errors, []);
  assert.equal(settled, 0);
  resolvers[1]!();
  await latest;
  assert.deepEqual(shown, rules);
  assert.deepEqual(errors, [""]);
  assert.equal(settled, 1);
});

test("loadRuleDetail returns an explicit error state when detail retrieval fails", async () => {
  const loadRuleDetail = (library as Record<string, unknown>).loadRuleDetail;
  assert.equal(typeof loadRuleDetail, "function", "expected detail state helper to be exported");
  const api = { getRule: async () => Promise.reject(new Error("detail unavailable")) } as unknown as ConnectorSessionClient;
  const result = await (loadRuleDetail as (client: ConnectorSessionClient, id: string) => Promise<{ status: string }>)(api, "missing-rule");
  assert.deepEqual(result, { status: "error" });
});

const preview: SyncPreview = { schemaVersion: "2026-09-10", previewId: "preview-1", expiresAt: "2099-09-10T12:05:00.000Z", source: { id: "agents-rule", rootId: "workspace-b", path: "AGENTS.md", format: "agents", version: "sha256:agents", title: "Agent instructions" }, target: { rootId: "workspace-a", directory: "target", relativePath: "target/CLAUDE.md", absolutePath: "C:\\rules\\target\\CLAUDE.md", format: "claude", state: "existing", contentVersion: "sha256:old", currentContent: "old\nsame" }, content: "new\nsame", warnings: [{ kind: "host_semantics", message: "Host discovery differs." }], canConfirm: true };

test("line diff identifies replacement and unchanged lines", () => {
  const diff = (syncPanel as Record<string, unknown>).buildLineDiff as (before: string, after: string) => { kind: string; text: string }[];
  assert.equal(typeof diff, "function");
  assert.deepEqual(diff("old\nsame", "new\nsame"), [
    { kind: "removed", text: "old" }, { kind: "added", text: "new" }, { kind: "same", text: "same" },
  ]);
});

test("preview view exposes target path, versions, warnings and read-only result before confirmation", () => {
  const View = (syncPanel as Record<string, unknown>).SyncPreviewView as Parameters<typeof createElement>[0];
  assert.equal(typeof View, "function");
  const markup = renderToStaticMarkup(createElement(View, { preview, confirming: false, stale: false, onConfirm: () => undefined }));
  assert.match(markup, /C:\\rules\\target\\CLAUDE\.md/);
  assert.match(markup, /sha256:agents/);
  assert.match(markup, /sha256:old/);
  assert.match(markup, /Host discovery differs/);
  assert.match(markup, /readOnly=""/);
  assert.match(markup, /确认写入目标文件/);
  assert.doesNotMatch(markup, /disabled=""[^>]*>确认写入目标文件/);
  assert.doesNotMatch(markup, /工具已加载/);
});

test("blocking preview and stale preview disable confirmation", () => {
  const View = (syncPanel as Record<string, unknown>).SyncPreviewView as Parameters<typeof createElement>[0];
  const blocked = renderToStaticMarkup(createElement(View, { preview: { ...preview, canConfirm: false, warnings: [{ kind: "blocking", message: "Cannot map." }] }, confirming: false, stale: false, onConfirm: () => undefined }));
  const stale = renderToStaticMarkup(createElement(View, { preview, confirming: false, stale: true, onConfirm: () => undefined }));
  assert.match(blocked, /Cannot map/);
  assert.match(blocked, /disabled=""[^>]*>确认写入目标文件/);
  assert.match(stale, /disabled=""[^>]*>确认写入目标文件/);
});

test("sync panel selects an authorized target and requires Skill metadata", () => {
  const Panel = (syncPanel as Record<string, unknown>).SyncPreviewPanel as Parameters<typeof createElement>[0];
  const source: RuleDetail = { ...rules[1]!, content: "# Agent instructions" };
  const markup = renderToStaticMarkup(createElement(Panel, { api: {} as ConnectorSessionClient, source, roots: [{ schemaVersion: "2026-09-10", id: "workspace-a", path: "C:\\rules" }], onComplete: () => undefined, onCancel: () => undefined }));
  assert.match(markup, /C:\\rules/);
  assert.match(markup, /目标格式/);
  assert.match(markup, /相对目录/);
  assert.match(markup, /生成预览/);
});

test("sync outcome copy distinguishes disk write, unchanged content and conflict", () => {
  const label = (syncPanel as Record<string, unknown>).syncOutcomeLabel as (status: SyncRecord["status"]) => string;
  assert.match(label("created"), /目标文件已写入/);
  assert.match(label("updated"), /目标文件已写入/);
  assert.match(label("unchanged"), /内容未变化/);
  assert.match(label("conflict"), /重新预览/);
  assert.doesNotMatch(label("created"), /工具已加载/);
});

test("sync records show newest first with paths, formats, status and failure reason but no body", () => {
  const View = (syncPanel as Record<string, unknown>).SyncRecordsView as Parameters<typeof createElement>[0];
  assert.equal(typeof View, "function");
  const older: SyncRecord = { id: "older", time: "2026-09-29T09:00:00.000Z", source: preview.source,
    target: { rootId: "workspace-a", relativePath: "target/CLAUDE.md", format: "claude" }, status: "created" };
  const newer: SyncRecord = { id: "newer", time: "2026-09-30T09:00:00.000Z",
    source: { ...preview.source, path: "secret-source/AGENTS.md", title: "private body sentinel" },
    target: { rootId: "workspace-a", relativePath: "failed/AGENTS.md", format: "agents" },
    status: "failed", errorCode: "CONFLICT", reason: "目标版本变化" };
  const markup = renderToStaticMarkup(createElement(View, { records: [older, newer] }));
  assert.ok(markup.indexOf("failed/AGENTS.md") < markup.indexOf("target/CLAUDE.md"));
  assert.match(markup, /secret-source\/AGENTS\.md/);
  assert.match(markup, /AGENTS\.md/);
  assert.match(markup, /CLAUDE\.md/);
  assert.match(markup, /同步失败/);
  assert.match(markup, /目标文件已写入/);
  assert.match(markup, /Connector 重启后可恢复/);
  assert.match(markup, /会话过期后清除/);
  assert.doesNotMatch(markup, /Connector 重启后清空/);
  assert.match(markup, /目标版本变化/);
  assert.doesNotMatch(markup, /private body sentinel|工具已加载/);
});

test("sync records show an empty state", () => {
  const View = (syncPanel as Record<string, unknown>).SyncRecordsView as Parameters<typeof createElement>[0];
  assert.equal(typeof View, "function");
  const markup = renderToStaticMarkup(createElement(View, { records: [] }));
  assert.match(markup, /暂无同步记录/);
});

test("sync record restoration reads the active paired session", async () => {
  const load = (library as Record<string, unknown>).loadSyncRecords as (api: ConnectorSessionClient) => Promise<SyncRecord[]>;
  assert.equal(typeof load, "function");
  const record: SyncRecord = { id: "saved", time: "2026-09-30T09:00:00.000Z", source: preview.source,
    target: { rootId: "workspace-a", relativePath: "target/CLAUDE.md", format: "claude" }, status: "updated" };
  const api = { getSyncRecords: async () => [record] } as unknown as ConnectorSessionClient;
  assert.deepEqual(await load(api), [record]);
});

function syncActionHarness(overrides: Partial<ConnectorSessionClient> = {}, onConfirmSettled?: () => void) {
  const source: RuleDetail = { ...rules[1]!, content: "# Agent instructions" };
  const calls: string[] = [];
  let form = { rootId: "workspace-a", directory: "target", format: "claude" as const, skillName: "", skillDescription: "" };
  const api = {
    createSyncPreview: async () => { calls.push("preview"); return preview; },
    confirmSync: async () => { calls.push("confirm"); return { id: "record-1", time: "2026-09-30T00:00:00Z", source: preview.source, target: { rootId: "workspace-a", relativePath: "target/CLAUDE.md", format: "claude" as const }, status: "created" as const }; },
    ...overrides,
  } as ConnectorSessionClient;
  const initial = (syncPanel as Record<string, unknown>).initialSyncPreviewState as () => unknown;
  const reduce = (syncPanel as Record<string, unknown>).syncPreviewReducer as (state: unknown, action: unknown) => unknown;
  const factory = (syncPanel as Record<string, unknown>).createSyncActions as (options: unknown) => { formChanged(): void; createPreview(): Promise<void>; confirm(): Promise<void>; cancel(): void; reloadSource(): Promise<void> };
  assert.equal(typeof initial, "function"); assert.equal(typeof reduce, "function"); assert.equal(typeof factory, "function");
  let state = initial();
  const dispatch = (action: unknown) => { state = reduce(state, action); };
  const actions = factory({ api, source, getForm: () => form, getState: () => state, dispatch,
    onComplete: () => calls.push("complete"), onCancel: () => calls.push("cancel"),
    onConfirmSettled,
    onReloadSource: async () => { calls.push("reload"); throw new Error("offline"); } });
  return { actions, calls, get state() { return state as { preview: SyncPreview | null; stale: boolean; error: string; busy: string | null } },
    get form() { return form }, setForm(next: typeof form) { form = next; actions.formChanged(); } };
}

test("finished confirmation refreshes records even when the Connector rejects the write", async () => {
  const harness = syncActionHarness({ confirmSync: async () => { harness.calls.push("confirm"); throw new Error("conflict"); } },
    () => harness.calls.push("records"));
  await harness.actions.createPreview();
  await harness.actions.confirm();
  assert.deepEqual(harness.calls, ["preview", "confirm", "records"]);
});

test("preview and cancel never call confirmation", async () => {
  const harness = syncActionHarness();
  await harness.actions.createPreview();
  assert.deepEqual(harness.calls, ["preview"]);
  assert.equal(harness.state.preview?.previewId, preview.previewId);
  harness.actions.cancel();
  assert.deepEqual(harness.calls, ["preview", "cancel"]);
});

test("Skill metadata is required and changing form invalidates confirmation", async () => {
  const harness = syncActionHarness();
  harness.setForm({ ...harness.form, format: "skill", skillName: "", skillDescription: "" });
  await harness.actions.createPreview();
  assert.deepEqual(harness.calls, []);
  harness.setForm({ ...harness.form, skillName: "review", skillDescription: "Review changes" });
  await harness.actions.createPreview();
  assert.deepEqual(harness.calls, ["preview"]);
  harness.setForm({ ...harness.form, skillDescription: "New description" });
  assert.equal(harness.state.preview, null);
  await harness.actions.confirm();
  assert.deepEqual(harness.calls, ["preview"]);
});

test("failed re-preview preserves form and old preview but blocks its confirmation", async () => {
  let attempts = 0;
  let rejectRefresh: ((error: unknown) => void) | undefined;
  const harness = syncActionHarness({ createSyncPreview: async () => {
    attempts++;
    if (attempts === 1) return preview;
    if (attempts === 3) return { ...preview, previewId: "fresh-preview" };
    return await new Promise<SyncPreview>((_resolve, reject) => { rejectRefresh = reject; });
  } });
  await harness.actions.createPreview();
  const originalForm = { ...harness.form };
  const pending = harness.actions.createPreview();
  assert.equal(harness.state.stale, true, "old preview must be disabled as soon as refresh starts");
  await harness.actions.confirm();
  assert.deepEqual(harness.calls, [], "refresh in flight must not confirm old preview");
  rejectRefresh?.(new SyncRequestError("CONFLICT", "规则已变化"));
  await pending;
  assert.deepEqual(harness.form, originalForm);
  assert.equal(harness.state.preview?.previewId, preview.previewId);
  assert.equal(harness.state.stale, true);
  assert.match(harness.state.error, /重新预览/);
  await harness.actions.confirm();
  assert.deepEqual(harness.calls, []);
  await harness.actions.createPreview();
  assert.equal(harness.state.preview?.previewId, "fresh-preview");
  assert.equal(harness.state.stale, false);
  await harness.actions.confirm();
  assert.deepEqual(harness.calls, ["confirm", "complete"]);
});

test("a batched refresh event cannot confirm the old preview before React rerenders", async () => {
  const initial = (syncPanel as Record<string, unknown>).initialSyncPreviewState as () => { preview: SyncPreview | null; busy: string | null; stale: boolean };
  const factory = (syncPanel as Record<string, unknown>).createSyncActions as (options: unknown) => { createPreview(): Promise<void>; confirm(): Promise<void> };
  const renderedState = { ...initial(), preview };
  const queued: unknown[] = [];
  let confirmCalls = 0;
  let rejectRefresh: ((error: unknown) => void) | undefined;
  const api = { createSyncPreview: () => new Promise<SyncPreview>((_resolve, reject) => { rejectRefresh = reject; }),
    confirmSync: async () => { confirmCalls++; throw new Error("should not confirm"); } } as unknown as ConnectorSessionClient;
  const actions = factory({ api, source: { ...rules[1]!, content: "# Agent instructions" },
    getForm: () => ({ rootId: "workspace-a", directory: "target", format: "claude", skillName: "", skillDescription: "" }),
    getState: () => renderedState, dispatch: (action: unknown) => queued.push(action),
    onComplete: () => undefined, onCancel: () => undefined });
  const pending = actions.createPreview();
  assert.ok(queued.length > 0);
  await actions.confirm();
  assert.equal(confirmCalls, 0);
  rejectRefresh?.(new SyncRequestError("UNAUTHORIZED", "未授权"));
  await pending;
});

test("successful confirmation reports created and source reload failure is visible in sync state", async () => {
  const harness = syncActionHarness();
  await harness.actions.createPreview();
  await harness.actions.reloadSource();
  assert.match(harness.state.error, /重新读取源规则失败/);
  assert.equal(harness.state.preview?.previewId, preview.previewId);
  await harness.actions.confirm();
  assert.deepEqual(harness.calls, ["preview", "reload", "confirm", "complete"]);
});

test("Skill to Skill preview needs no new metadata and omits it from the request", async () => {
  let request: unknown;
  let state = syncPanel.initialSyncPreviewState();
  const source = { ...rules[0]!, content: "---\nname: Review\ndescription: Existing\n---\nBody" };
  const api = { createSyncPreview: async (input: unknown) => { request = input; return preview; } } as ConnectorSessionClient;
  const actions = syncPanel.createSyncActions({ api, source,
    getForm: () => ({ rootId: "workspace-a", directory: "copy", format: "skill", skillName: "", skillDescription: "" }),
    getState: () => state, dispatch: (action) => { state = syncPanel.syncPreviewReducer(state, action); },
    onComplete: () => undefined, onCancel: () => undefined });
  await actions.createPreview();
  assert.deepEqual(request, { sourceRuleId: "skill-rule", sourceVersion: "sha256:review", targetRootId: "workspace-a", targetDirectory: "copy", targetFormat: "skill" });
  assert.equal(state.preview?.previewId, preview.previewId);
  const markup = renderToStaticMarkup(createElement(syncPanel.SyncPreviewPanel, { api, source, roots: [{ id: "workspace-a", path: "/rules" }], onComplete: () => undefined, onCancel: () => undefined }));
  assert.doesNotMatch(markup, /Skill 名称（必填）|Skill 描述（必填）/);
  assert.match(markup, /生成预览/);
});

test("labels pairing suggestions with their host and falls back for unknown hosts", () => {
  const label = (library as Record<string, unknown>).suggestionHostLabel as (host: string, suggestionId?: string) => string;
  assert.equal(typeof label, "function", "expected the host-specific suggestion label helper");
  assert.equal(label("claude-code"), "Claude Code");
  assert.equal(label("codex"), "Codex");
  assert.equal(label("codex", "agent-skills"), "Codex Skills");
  assert.equal(label("trae"), "Trae");
  assert.equal(label("workbuddy"), "WorkBuddy");
  assert.equal(label("deepseek-harness"), "DeepSeek Harness");
  assert.equal(label("future-tool"), "其他工具");
});

test("native tool-rule Markdown is labeled as a source format and is not offered as a sync target", () => {
  const source: RuleDetail = { ...rules[1]!, format: "tool-rule", relativePath: ".trae/rules/security.md", fileName: "security.md", content: "# Native rule" };
  const markup = renderToStaticMarkup(createElement(syncPanel.SyncPreviewPanel, { api: {} as ConnectorSessionClient, source, roots: [{ id: "workspace-a", path: "/rules" }], onComplete: () => undefined, onCancel: () => undefined }));
  assert.match(markup, /宿主原生规则 Markdown/);
  assert.doesNotMatch(markup, /<option[^>]*>宿主原生规则 Markdown<\/option>/);
  const canConvert = (library as Record<string, unknown>).canConvertRule as (format: string) => boolean;
  assert.equal(canConvert("tool-rule"), false);
  assert.equal(canConvert("agents"), true);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("page detail reload cannot overwrite a newer selection or show a stale failure", async () => {
  const factory = (library as Record<string, unknown>).createRuleDetailLoader as (api: ConnectorSessionClient) => { invalidate(): void; load(id: string, onDetail: (detail: RuleDetail) => void, onError?: () => void): Promise<void> };
  assert.equal(typeof factory, "function");
  const old = deferred<RuleDetail>();
  const newer = { ...rules[1]!, content: "B content" };
  const api = { getRule: async (id: string) => id === rules[0]!.id ? old.promise : newer } as ConnectorSessionClient;
  const loader = factory(api);
  let detail: RuleDetail | undefined;
  let errors = 0;
  const pending = loader.load(rules[0]!.id, (value) => { detail = value; }, () => { errors++; });
  loader.invalidate(); // The page selection event invalidates before its next effect runs.
  await loader.load(newer.id, (value) => { detail = value; });
  old.resolve({ ...rules[0]!, content: "A content" });
  await pending;
  assert.equal(detail?.id, "agents-rule");
  assert.equal(detail?.content, "B content");
  const stale = deferred<RuleDetail>();
  const failedLoader = factory({ getRule: () => stale.promise } as unknown as ConnectorSessionClient);
  const failed = failedLoader.load("skill-rule", (value) => { detail = value; }, () => { errors++; });
  failedLoader.invalidate();
  stale.reject(new Error("late A failure"));
  await failed;
  assert.equal(errors, 0);
});

test("page records recover from initial failure and refresh after successful confirmation", async () => {
  const factory = (library as Record<string, unknown>).createSyncRecordsLoader as (api: ConnectorSessionClient, onRecords: (records: SyncRecord[]) => void, onError: (message: string) => void) => { refresh(): Promise<void>; invalidate(): void };
  assert.equal(typeof factory, "function");
  let records: SyncRecord[] | null = null;
  let error = "";
  let reads = 0;
  const record: SyncRecord = { id: "record-1", time: "2026-09-30T00:00:00Z", source: preview.source, target: { rootId: "workspace-a", relativePath: "target/CLAUDE.md", format: "claude" }, status: "created" };
  let confirmed = false;
  const api = { getSyncRecords: async () => { if (++reads === 1) throw new Error("offline"); return confirmed ? [record] : []; },
    createSyncPreview: async () => preview, confirmSync: async () => { confirmed = true; return record; } } as ConnectorSessionClient;
  const loader = factory(api, (value) => { records = value; }, (value) => { error = value; });
  await loader.refresh();
  assert.match(error, /同步记录/);
  assert.equal(records, null);
  await loader.refresh(); // Same operation is bound to the page retry control.
  assert.deepEqual(records, []);
  assert.equal(error, "");
  const harness = syncActionHarness(api, () => { void loader.refresh(); });
  await harness.actions.createPreview();
  await harness.actions.confirm();
  assert.deepEqual(records, [record]);
});

test("page records ignore an old request that resolves after a newer refresh", async () => {
  const factory = (library as Record<string, unknown>).createSyncRecordsLoader as (api: ConnectorSessionClient, onRecords: (records: SyncRecord[]) => void, onError: (message: string) => void) => { refresh(): Promise<void>; invalidate(): void };
  assert.equal(typeof factory, "function");
  const old = deferred<SyncRecord[]>();
  let reads = 0;
  let records: SyncRecord[] | null = null;
  const newest: SyncRecord = { id: "newest", time: "2026-09-30T00:00:00Z", source: preview.source, target: { rootId: "workspace-a", relativePath: "target/CLAUDE.md", format: "claude" }, status: "updated" };
  const loader = factory({ getSyncRecords: () => ++reads === 1 ? old.promise : Promise.resolve([newest]) } as unknown as ConnectorSessionClient,
    (value) => { records = value; }, () => undefined);
  const pending = loader.refresh();
  await loader.refresh();
  old.resolve([]);
  await pending;
  assert.deepEqual(records, [newest]);
});
