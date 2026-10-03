import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RuleSessionStore, SESSION_COOKIE_MAX_AGE_SECONDS } from "../apps/connector/src/auth/sessions.js";
import { RuleRepository, type RuleRepositoryOptions } from "../apps/connector/src/rules/repository.js";
import { RuleSyncService, RuleSyncServiceError } from "../apps/connector/src/sync/service.js";
import { ConnectorStateStore } from "../apps/connector/src/state/store.js";

async function setup(t: test.TestContext, options?: RuleRepositoryOptions) {
  const root = await mkdtemp(path.join(os.tmpdir(), "skillstudio-sync-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "AGENTS.md"), "source secret\n", "utf8");
  const repository = new RuleRepository(options);
  const scan = await repository.addRoot(root);
  const source = scan.rules[0]!;
  let now = Date.parse("2026-09-29T00:00:00.000Z");
  let id = 0;
  const service = new RuleSyncService(repository, { now: () => now, previewId: () => `preview-${++id}` });
  const request = { sourceRuleId: source.id, sourceVersion: source.contentVersion, targetRootId: scan.root.id,
    targetDirectory: "target", targetFormat: "claude" as const };
  return { root, repository, service, request, advance: (ms: number) => { now += ms; }, rootId: scan.root.id };
}

function isCode(code: string) {
  return (error: unknown) => error instanceof RuleSyncServiceError && error.code === code;
}

test("preview is read-only, expires after five minutes, and hides the internal session ID", async (t) => {
  const { root, service, request, advance, rootId } = await setup(t);
  const preview = await service.createPreview("internal-secret-session", request);
  assert.equal(preview.expiresAt, "2026-09-29T00:05:00.000Z");
  assert.equal(preview.target.state, "missing");
  assert.equal(preview.content, "source secret\n");
  assert.equal(JSON.stringify(preview).includes("internal-secret-session"), false);
  await assert.rejects(readFile(path.join(root, "target", "CLAUDE.md")), { code: "ENOENT" });
  advance(300_000);
  await assert.rejects(service.confirm("internal-secret-session", preview.previewId, (id) => id === rootId), isCode("PREVIEW_EXPIRED"));
});

test("expired preview content is evicted before a new preview is stored", async (t) => {
  const { repository, request } = await setup(t);
  let now = Date.parse("2026-09-29T00:00:00.000Z");
  const service = new RuleSyncService(repository, { now: () => now, previewId: () => "reusable-preview-id" });
  const first = await service.createPreview("session-a", request);
  now += 300_000;
  const second = await service.createPreview("session-a", request);
  assert.equal(second.previewId, first.previewId);
  assert.equal(second.expiresAt, "2026-09-29T00:10:00.000Z");
});

test("one session can confirm only once and another session cannot use its preview", async (t) => {
  const { root, service, request, rootId } = await setup(t);
  const preview = await service.createPreview("session-a", request);
  await assert.rejects(service.confirm("session-b", preview.previewId, () => true), isCode("NOT_FOUND"));
  const record = await service.confirm("session-a", preview.previewId, (id) => id === rootId);
  assert.equal(record.status, "created");
  assert.equal(await readFile(path.join(root, "target", "CLAUDE.md"), "utf8"), preview.content);
  await assert.rejects(service.confirm("session-a", preview.previewId, () => true), isCode("NOT_FOUND"));
  assert.equal(service.listRecords("session-b").length, 0);
  assert.equal(JSON.stringify(record).includes("session-a"), false);
});

test("completed sync history survives service reconstruction while previews and content do not", async (t) => {
  const { root, repository, request } = await setup(t);
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "skillstudio-sync-state-"));
  t.after(async () => rm(dataDirectory, { recursive: true, force: true }));
  const stateStore = new ConnectorStateStore(dataDirectory);
  await stateStore.save({
    roots: repository.exportRootGrants(),
    sessions: [{ id: "session-persistent", tokenHash: "c".repeat(64), rootIds: [request.targetRootId] }],
    syncRecords: [],
  });
  const service = new RuleSyncService(repository, { stateStore });
  const preview = await service.createPreview("session-persistent", request);
  await service.confirm("session-persistent", preview.previewId, () => true);

  const serialized = await readFile(stateStore.filePath, "utf8");
  assert.equal(serialized.includes("source secret"), false);
  assert.equal(serialized.includes(preview.content), false);
  assert.equal((JSON.parse(serialized) as { syncRecords: { records: { source: { title: string } }[] }[] }).syncRecords[0]?.records[0]?.source.title, "");
  const restarted = new RuleSyncService(repository);
  restarted.restoreHistory((await stateStore.load()).syncRecords, new Set(["session-persistent"]));
  assert.equal(restarted.listRecords("session-persistent").length, 1);
  assert.equal(restarted.listRecords("session-persistent")[0]?.source.title, "");
  await assert.rejects(restarted.confirm("session-persistent", preview.previewId, () => true), isCode("NOT_FOUND"));
});

test("history persistence failure after a target write keeps the successful result status", async (t) => {
  const { root, repository, request } = await setup(t);
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "skillstudio-sync-history-warning-"));
  t.after(async () => rm(dataDirectory, { recursive: true, force: true }));
  const stateStore = new ConnectorStateStore(dataDirectory);
  await stateStore.save({ roots: repository.exportRootGrants(),
    sessions: [{ id: "session-history-fails", tokenHash: "d".repeat(64), rootIds: [request.targetRootId] }], syncRecords: [] });
  const service = new RuleSyncService(repository);
  let failOnce = true;
  service.setPersistence(async (histories) => {
    if (failOnce) { failOnce = false; throw new Error("injected history persistence failure"); }
    await stateStore.update((current) => ({ ...current, syncRecords: histories }));
  });
  const preview = await service.createPreview("session-history-fails", request);
  const result = await service.confirm("session-history-fails", preview.previewId, () => true);
  assert.equal(result.status, "created");
  assert.match(result.reason ?? "", /history|历史.*持久/i);
  assert.equal(result.errorCode, undefined);
  assert.equal(service.listRecords("session-history-fails").length, 1);
  assert.equal(service.listRecords("session-history-fails")[0]?.status, "created");
  assert.equal(await readFile(path.join(root, "target", "CLAUDE.md"), "utf8"), preview.content);
  await assert.rejects(service.confirm("session-history-fails", preview.previewId, () => true), isCode("NOT_FOUND"));

  const nextPreview = await service.createPreview("session-history-fails", { ...request, targetDirectory: "target-again" });
  await service.confirm("session-history-fails", nextPreview.previewId, () => true);
  const restarted = new RuleSyncService(repository);
  restarted.restoreHistory((await stateStore.load()).syncRecords, new Set(["session-history-fails"]));
  assert.match(restarted.listRecords("session-history-fails").find(({ id }) => id === preview.previewId)?.reason ?? "", /历史.*持久/);
});

test("mutating the returned preview cannot change the server-side confirmed content or path", async (t) => {
  const { root, service, request } = await setup(t);
  const preview = await service.createPreview("session-a", request);
  preview.content = "injected content";
  preview.target.directory = "injected";
  await service.confirm("session-a", preview.previewId, () => true);
  assert.equal(await readFile(path.join(root, "target", "CLAUDE.md"), "utf8"), "source secret\n");
  await assert.rejects(readFile(path.join(root, "injected", "CLAUDE.md")), { code: "ENOENT" });
});

test("confirmation checks authorization for both source and target roots", async (t) => {
  const { root, repository, service, request } = await setup(t);
  const other = await mkdtemp(path.join(os.tmpdir(), "skillstudio-sync-target-"));
  t.after(async () => rm(other, { recursive: true, force: true }));
  const targetRoot = await repository.addRoot(other);
  const preview = await service.createPreview("session-a", { ...request, targetRootId: targetRoot.root.id });
  await assert.rejects(service.confirm("session-a", preview.previewId, (id) => id === request.targetRootId), isCode("UNAUTHORIZED"));
  assert.equal(service.listRecords("session-a")[0]?.status, "failed");
  await assert.rejects(readFile(path.join(other, "target", "CLAUDE.md")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(root, "AGENTS.md"), "utf8"), "source secret\n");
});

test("confirmation rejects revoked source-root authorization", async (t) => {
  const { repository, service, request } = await setup(t);
  const other = await mkdtemp(path.join(os.tmpdir(), "skillstudio-sync-source-auth-"));
  t.after(async () => rm(other, { recursive: true, force: true }));
  const targetRoot = await repository.addRoot(other);
  const preview = await service.createPreview("session-a", { ...request, targetRootId: targetRoot.root.id });
  await assert.rejects(service.confirm("session-a", preview.previewId, (id) => id === targetRoot.root.id), isCode("UNAUTHORIZED"));
  assert.equal(service.listRecords("session-a")[0]?.status, "failed");
  await assert.rejects(readFile(path.join(other, "target", "CLAUDE.md")), { code: "ENOENT" });
});

test("a normalized source-target identity is rejected before preview", async (t) => {
  const { service, request } = await setup(t);
  await assert.rejects(service.createPreview("session-a", { ...request, targetDirectory: ".", targetFormat: "agents" }), isCode("INVALID_REQUEST"));
});

test("source and target edits after preview yield conflict records without writing", async (t) => {
  const { root, repository, service, request, rootId } = await setup(t);
  const sourcePreview = await service.createPreview("session-a", request);
  await writeFile(path.join(root, "AGENTS.md"), "changed source\n", "utf8");
  await assert.rejects(service.confirm("session-a", sourcePreview.previewId, () => true), (error: unknown) => {
    assert.ok(error instanceof RuleSyncServiceError);
    assert.equal(error.code, "CONFLICT");
    assert.equal((error as RuleSyncServiceError & { currentVersion: string }).currentVersion, createHash("sha256").update("changed source\n").digest("hex"));
    assert.equal(JSON.stringify(error).includes("changed source"), false);
    return true;
  });
  await assert.rejects(readFile(path.join(root, "target", "CLAUDE.md")), { code: "ENOENT" });

  const source = await repository.getRule(request.sourceRuleId);
  const targetPreview = await service.createPreview("session-a", { ...request, sourceVersion: source.contentVersion });
  await repository.writeSyncTarget({ rootId, relativeDirectory: "target", format: "claude", content: "external target secret\n", expectedVersion: null });
  await assert.rejects(service.confirm("session-a", targetPreview.previewId, () => true), (error: unknown) => {
    assert.ok(error instanceof RuleSyncServiceError);
    assert.equal(error.code, "CONFLICT");
    assert.equal((error as RuleSyncServiceError & { currentVersion: string }).currentVersion, createHash("sha256").update("external target secret\n").digest("hex"));
    assert.equal(JSON.stringify(error).includes("external target secret"), false);
    return true;
  });
  assert.equal(await readFile(path.join(root, "target", "CLAUDE.md"), "utf8"), "external target secret\n");
  assert.deepEqual(service.listRecords("session-a").map((record) => record.status), ["conflict", "conflict"]);
  assert.equal(JSON.stringify(service.listRecords("session-a")).includes("secret"), false);
});

test("repository write conflicts preserve only current version at the service boundary", async (t) => {
  const { root, service, request } = await setup(t, {
    beforeSyncPublishForTests: async (_temp, filePath) => { await writeFile(filePath, "SECRET boundary body", "utf8"); },
  });
  const preview = await service.createPreview("session-a", request);
  await assert.rejects(service.confirm("session-a", preview.previewId, () => true), (error: unknown) => {
    assert.ok(error instanceof RuleSyncServiceError);
    assert.equal(error.code, "CONFLICT");
    assert.equal((error as RuleSyncServiceError & { currentVersion: string }).currentVersion, createHash("sha256").update("SECRET boundary body").digest("hex"));
    assert.equal(JSON.stringify(error).includes("SECRET boundary body"), false);
    return true;
  });
  assert.equal(await readFile(path.join(root, "target", "CLAUDE.md"), "utf8"), "SECRET boundary body");
});

test("unchanged targets are not rewritten and records keep only the newest 100 per session", async (t) => {
  const { root, service, request } = await setup(t);
  await writeFile(path.join(root, "CLAUDE.md"), "source secret\n", "utf8");
  for (let i = 0; i < 101; i++) {
    const preview = await service.createPreview("session-a", { ...request, targetDirectory: "." });
    assert.equal(preview.target.state, "unchanged");
    const record = await service.confirm("session-a", preview.previewId, () => true);
    assert.equal(record.status, "unchanged");
  }
  const records = service.listRecords("session-a");
  assert.equal(records.length, 100);
  assert.equal(records[0]?.id, "preview-101");
  assert.equal(records.at(-1)?.id, "preview-2");
  assert.equal(JSON.stringify(records).includes("source secret"), false);
  assert.deepEqual(service.listRecords("session-b"), []);
});

test("session ID resolves only a valid Bearer session and is unrelated to bootstrap token", async () => {
  const store = new RuleSessionStore("bootstrap-secret");
  const request = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} }) as IncomingMessage;
  assert.equal(store.getSessionId(request()), null);
  assert.equal(store.getSessionId(request("bootstrap-secret")), null);
  const reservation = store.reserveBootstrap(request("bootstrap-secret"));
  assert.ok(reservation);
  const bearer = await store.commitBootstrap(reservation, ["root-a"]);
  assert.ok(bearer);
  const sessionId = store.getSessionId(request(bearer));
  assert.ok(sessionId);
  assert.notEqual(sessionId, bearer);
  assert.notEqual(sessionId, "bootstrap-secret");
  assert.equal(store.getSessionId(request(bearer)), sessionId);
  assert.equal(store.getSessionId(request("wrong")), null);
});

test("session credentials expire at the same epoch deadline as their persistent cookie grant", async () => {
  let now = 1_800_000_000_000;
  const store = new RuleSessionStore("bootstrap-secret", { now: () => now, epochNow: () => now });
  const request = (token?: string) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} }) as IncomingMessage;
  let persisted: Array<{ expiresAt?: number }> = [];
  store.setPersistence(async (sessions) => { persisted = sessions; });
  const reservation = store.reserveBootstrap(request("bootstrap-secret"));
  assert.ok(reservation);
  const token = await store.commitBootstrap(reservation, ["root-a"]);
  assert.ok(token);
  assert.equal(persisted[0]?.expiresAt, now + SESSION_COOKIE_MAX_AGE_SECONDS * 1000);
  assert.equal(store.isAuthorized(request(token)), true);

  now += SESSION_COOKIE_MAX_AGE_SECONDS * 1000;
  assert.equal(store.isAuthorized(request(token)), false);
  assert.equal(store.getSessionId(request(token)), null);
  assert.deepEqual(store.exportPersistedSessions(), []);
});
