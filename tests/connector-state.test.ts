import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ConnectorStateStore, type ConnectorStateSnapshot } from "../apps/connector/src/state/store.js";
import { RuleRepository } from "../apps/connector/src/rules/repository.js";

function snapshot(): ConnectorStateSnapshot {
  return {
    roots: [{ id: "root-id", path: "C:\\private\\workspace", profile: "project", dev: "1", ino: "2" }],
    sessions: [{ id: "session-id", tokenHash: "a".repeat(64), rootIds: ["root-id"], expiresAt: 2_000_000_000_000 }],
    syncRecords: [{ sessionId: "session-id", records: [] }],
  };
}

test("connector state persists only token hashes and creates a restrictive state file", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "skillstudio-state-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const state = new ConnectorStateStore(directory);
  await state.save(snapshot());

  const file = await readFile(state.filePath, "utf8");
  const permissions = (await lstat(state.filePath)).mode & 0o777;
  assert.equal(file.includes("session-id"), true);
  assert.equal(file.includes("a".repeat(64)), true);
  assert.equal(file.includes("plaintext-session-token"), false);
  assert.equal(permissions, process.platform === "win32" ? permissions : 0o600);
  assert.equal((await lstat(directory)).mode & 0o777, process.platform === "win32" ? (await lstat(directory)).mode & 0o777 : 0o700);
  assert.deepEqual(await state.load(), snapshot());
});

test("connector state migrates legacy sessions once and prunes expired sessions with their history", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "skillstudio-state-expiry-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const state = new ConnectorStateStore(directory, () => now);
  const legacy = snapshot();
  delete (legacy.sessions[0] as { expiresAt?: number }).expiresAt;
  await writeFile(state.filePath, JSON.stringify({ version: 1, ...legacy }));

  const migrated = await state.load();
  assert.equal(migrated.sessions[0]?.expiresAt, now + 30 * 24 * 60 * 60 * 1000);
  assert.equal(migrated.syncRecords[0]?.sessionId, "session-id");
  const onDisk = JSON.parse(await readFile(state.filePath, "utf8")) as { sessions: Array<{ expiresAt: number }> };
  assert.equal(onDisk.sessions[0]?.expiresAt, now + 30 * 24 * 60 * 60 * 1000);

  now += 30 * 24 * 60 * 60 * 1000;
  const expired = await new ConnectorStateStore(directory, () => now).load();
  assert.deepEqual(expired.sessions, []);
  assert.deepEqual(expired.syncRecords, []);
});

test("connector state rejects corrupt and unsupported snapshots without resetting them", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "skillstudio-state-invalid-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const state = new ConnectorStateStore(directory);
  await writeFile(state.filePath, JSON.stringify({ version: 999, roots: [], sessions: [], syncRecords: [] }));
  await assert.rejects(state.load(), /unsupported|invalid|corrupt/i);
  assert.match(await readFile(state.filePath, "utf8"), /999/);
  await writeFile(state.filePath, JSON.stringify({ version: 1, ...snapshot(), sessionToken: "plaintext-secret" }));
  await assert.rejects(state.load(), /unsupported|invalid|corrupt/i);
  assert.match(await readFile(state.filePath, "utf8"), /plaintext-secret/);
});

test("connector state serializes concurrent updates and retains the last complete snapshot", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "skillstudio-state-concurrent-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const state = new ConnectorStateStore(directory);
  const first = snapshot();
  const second = snapshot();
  second.sessions = [{ id: "later", tokenHash: "b".repeat(64), rootIds: ["root-id"] }];
  second.syncRecords = [];
  await Promise.all([state.save(first), state.save(second)]);
  const restored = await state.load();
  assert.ok(["session-id", "later"].includes(restored.sessions[0]!.id));
  assert.equal(restored.roots.length, 1);
});

test("concurrent state updates transform the latest snapshot instead of losing one another", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "skillstudio-state-update-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const state = new ConnectorStateStore(directory);
  await state.save(snapshot());
  await Promise.all([
    state.update((current) => ({ ...current, roots: current.roots.map((root) => ({ ...root, path: "C:\\private\\workspace-2" })) })),
    state.update((current) => ({ ...current, sessions: [{ id: "later", tokenHash: "b".repeat(64), rootIds: ["root-id"] }], syncRecords: [] })),
  ]);
  const restored = await state.load();
  assert.equal(restored.roots[0]?.path, "C:\\private\\workspace-2");
  assert.equal(restored.sessions[0]?.id, "later");
});

test("authorized roots restore with their stable IDs and profile only when directory identity matches", async (t) => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "skillstudio-root-restore-"));
  t.after(async () => rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, "rules");
  await import("node:fs/promises").then(({ mkdir, writeFile }) => mkdir(root).then(() => writeFile(path.join(root, "AGENTS.md"), "# test")));
  const original = new RuleRepository();
  const scan = await original.addRoot(root, "codex-user");
  const grant = original.exportRootGrants()[0]!;
  const restored = new RuleRepository();
  assert.deepEqual(await restored.restoreRoots([grant]), new Set([scan.root.id]));
  assert.deepEqual(restored.listRoots(), [scan.root]);
  assert.equal(restored.listRules()[0]?.relativePath, "AGENTS.md");

  await rm(root, { recursive: true });
  await import("node:fs/promises").then(({ mkdir, writeFile }) => mkdir(root).then(() => writeFile(path.join(root, "AGENTS.md"), "# replacement")));
  const replaced = new RuleRepository();
  assert.deepEqual(await replaced.restoreRoots([grant]), new Set());
  assert.deepEqual(replaced.listRoots(), []);
});
