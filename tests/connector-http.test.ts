import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { type CreateSyncPreviewRequest, type HarnessReport, type RuleDetail, type RuleRootSuggestion, type RuleSummary, type SyncPreview, type SyncRecord } from "@skillstudio/contracts";
import { createConnectorServer } from "../apps/connector/src/http/server.js";
import { RuleRepository, RuleRepositoryError } from "../apps/connector/src/rules/repository.js";
import { RuleSessionStore } from "../apps/connector/src/auth/sessions.js";
import { RuleSyncService } from "../apps/connector/src/sync/service.js";
import { ConnectorStateStore } from "../apps/connector/src/state/store.js";

const reports: HarnessReport[] = ["codex", "hermes", "deepseek"].map((kind) => ({
  schemaVersion: "2026-09-10",
  kind: kind as HarnessReport["kind"],
  displayName: `${kind} Harness`,
  executablePath: null,
  detectedVersion: null,
  facts: [],
}));

async function withConnector(
  run: (baseUrl: string) => Promise<void>,
  options: { rules?: RuleRepository; sync?: RuleSyncService; isRuleSessionAuthorized?: () => boolean; isRuleRootAuthorized?: (_request: unknown, rootId: string) => boolean; sessions?: RuleSessionStore; homeDirectory?: string; claudeConfigDirectory?: string; afterCandidateInspectionForTests?: (candidatePath: string) => void | Promise<void> } = {},
): Promise<void> {
  const connector = createConnectorServer({
    port: 0,
    requestId: () => "request-123",
    discoverHarnesses: async () => reports,
    isRuleRootAuthorized: options.isRuleRootAuthorized ?? (() => true),
    ...options,
  });
  const port = await connector.listen();

  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await connector.close();
  }
}

async function withRules(run: (rules: RuleRepository, summaries: RuleSummary[], detail: RuleDetail) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-http-rules-"));
  const repository = new RuleRepository();
  try {
    await writeFile(path.join(root, "AGENTS.md"), "# Review rules\n\nUse review checklists.", "utf8");
    await writeFile(path.join(root, "CLAUDE.md"), "# Claude guidance\n\nKeep changes small.", "utf8");
    const scan = await repository.addRoot(root);
    const detail = await repository.getRule(scan.rules[0]!.id);
    await run(repository, scan.rules, detail);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withRuleRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-bootstrap-rules-"));
  try {
    await writeFile(path.join(root, "AGENTS.md"), "# Bootstrap rules\n\nRead from an authorized root.", "utf8");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function assertSafeJsonHeaders(response: Response): void {
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
}

function syncSessionOptions(rules: RuleRepository, allowedRoots: Set<string>) {
  return {
    rules,
    isRuleSessionAuthorized: () => true,
    isRuleRootAuthorized: (_request: unknown, rootId: string) => allowedRoots.has(rootId),
    sessions: { getSessionId: (request: { headers: { authorization?: string } }) => request.headers.authorization?.slice(7) ?? null } as RuleSessionStore,
  };
}

function syncHeaders(session = "session-a") {
  return { Authorization: `Bearer ${session}`, "Content-Type": "application/json" };
}

function syncRequest(source: RuleDetail, targetRootId: string, targetDirectory = "synced"): CreateSyncPreviewRequest {
  return { sourceRuleId: source.id, sourceVersion: source.contentVersion, targetRootId, targetDirectory, targetFormat: "agents" };
}

function postSync(baseUrl: string, route: string, body: unknown, session = "session-a") {
  return fetch(`${baseUrl}${route}`, { method: "POST", headers: syncHeaders(session), body: JSON.stringify(body) });
}

test("returns the exact versioned health envelope with an injected request id", async () => {
  await withConnector(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`);

    assert.equal(response.status, 200);
    assertSafeJsonHeaders(response);
    assert.deepEqual(await response.json(), {
      schemaVersion: "2026-09-10",
      requestId: "request-123",
      data: { status: "ok" },
    });
  });
});

test("returns three injected harness reports through the loopback API", async () => {
  await withConnector(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/harnesses`);

    assert.equal(response.status, 200);
    assertSafeJsonHeaders(response);
    assert.deepEqual(await response.json(), {
      schemaVersion: "2026-09-10",
      requestId: "request-123",
      data: reports,
    });
  });
});

test("lists authenticated rule summaries filtered by q and format", async () => {
  await withRules(async (rules, summaries) => {
    await withConnector(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/rules?q=review&format=agents`);

      assert.equal(response.status, 200);
      assertSafeJsonHeaders(response);
      assert.deepEqual(await response.json(), {
        schemaVersion: "2026-09-10",
        requestId: "request-123",
        data: [summaries.find((rule) => rule.format === "agents")],
      });
    }, { rules, isRuleSessionAuthorized: () => true });
  });
});

test("rescans an authorized root and rejects scans outside the paired roots", async () => {
  await withRules(async (rules) => {
    const root = rules.listRoots()[0]!;
    const addedPath = path.join(root.path, "external-skill", "SKILL.md");
    await mkdir(path.dirname(addedPath), { recursive: true });
    await writeFile(addedPath, "---\nname: external-skill\ndescription: Added outside the app.\n---\n\n# External skill\n", "utf8");

    await withConnector(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/roots/${encodeURIComponent(root.id)}/scan`, { method: "POST" });
      assert.equal(response.status, 200);
      assertSafeJsonHeaders(response);
      const envelope = await response.json() as { data: { rules: RuleSummary[]; issues: unknown[] } };
      assert.ok(envelope.data.rules.some((rule) => rule.relativePath === "external-skill/SKILL.md"));
      assert.deepEqual(envelope.data.issues, []);
    }, { rules, isRuleSessionAuthorized: () => true, isRuleRootAuthorized: (_request, rootId) => rootId === root.id });

    await withConnector(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/roots/${encodeURIComponent(root.id)}/scan`, { method: "POST" });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), {
        code: "PATH_OUTSIDE_ROOT",
        message: "该会话未授权此规则根目录。",
        requestId: "request-123",
      });
    }, { rules, isRuleSessionAuthorized: () => true, isRuleRootAuthorized: () => false });
  });
});

test("adds and revokes authorized roots without deleting their files or ending an empty session", async () => {
  const firstRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-managed-root-first-"));
  const secondRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-managed-root-second-"));
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "skillstudio-managed-root-state-"));
  await writeFile(path.join(firstRoot, "AGENTS.md"), "# First root", "utf8");
  const secondRulePath = path.join(secondRoot, "SKILL.md");
  await writeFile(secondRulePath, "---\nname: second\ndescription: Second root\n---\n\n# Second root", "utf8");
  const stateStore = new ConnectorStateStore(stateDirectory);
  let connector = createConnectorServer({ port: 0, requestId: () => "request-123", bootstrapToken: "bootstrap-123", stateStore });
  await connector.restore();
  let port = await connector.listen();
  let baseUrl = `http://127.0.0.1:${port}`;
  try {
    const paired = await fetch(`${baseUrl}/api/bootstrap`, {
      method: "POST",
      headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
      body: JSON.stringify({ roots: [firstRoot] }),
    });
    assert.equal(paired.status, 201);
    const cookie = paired.headers.get("set-cookie")?.split(";", 1)[0];
    assert.ok(cookie);
    const headers = { Cookie: cookie!, "Content-Type": "application/json" };

    const initial = await fetch(`${baseUrl}/api/session`, { headers });
    assert.deepEqual((await initial.json() as { data: { roots: unknown[] } }).data.roots.map((root) => (root as { path: string }).path), [firstRoot]);

    const added = await fetch(`${baseUrl}/api/roots`, { method: "POST", headers, body: JSON.stringify({ path: secondRoot }) });
    assert.equal(added.status, 201);
    const addedData = (await added.json() as { data: { root: { id: string; availability: string }; rules: RuleSummary[] } }).data;
    assert.equal(addedData.root.availability, "available");
    assert.equal(addedData.rules.length, 1);

    const listed = await fetch(`${baseUrl}/api/session`, { headers });
    const listedRoots = (await listed.json() as { data: { roots: Array<{ id: string; path: string }> } }).data.roots;
    assert.equal(listedRoots.length, 2);
    const revoked = await fetch(`${baseUrl}/api/roots/${encodeURIComponent(addedData.root.id)}`, { method: "DELETE", headers });
    assert.equal(revoked.status, 200);
    assert.equal((await readFile(secondRulePath, "utf8")).includes("# Second root"), true);

    const revokeLast = await fetch(`${baseUrl}/api/roots/${encodeURIComponent(listedRoots[0]!.id)}`, { method: "DELETE", headers });
    assert.equal(revokeLast.status, 200);
    const emptySession = await fetch(`${baseUrl}/api/session`, { headers });
    assert.equal(emptySession.status, 200);
    assert.deepEqual((await emptySession.json() as { data: { roots: unknown[] } }).data.roots, []);

    await connector.close();
    connector = createConnectorServer({ port: 0, requestId: () => "request-123", stateStore });
    await connector.restore();
    port = await connector.listen();
    baseUrl = `http://127.0.0.1:${port}`;
    const restoredEmptySession = await fetch(`${baseUrl}/api/session`, { headers });
    assert.equal(restoredEmptySession.status, 200);
    assert.deepEqual((await restoredEmptySession.json() as { data: { roots: unknown[] } }).data.roots, []);

    const readded = await fetch(`${baseUrl}/api/roots`, { method: "POST", headers, body: JSON.stringify({ path: secondRoot }) });
    assert.equal(readded.status, 201);
  } finally {
    await connector.close();
    await rm(firstRoot, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("returns an authenticated rule detail and NOT_FOUND for an unknown id", async () => {
  await withRules(async (rules, _summaries, detail) => {
    await withConnector(async (baseUrl) => {
      const found = await fetch(`${baseUrl}/api/rules/${detail.id}`);
      assert.equal(found.status, 200);
      assert.deepEqual((await found.json() as { data: RuleDetail }).data, detail);

      const missing = await fetch(`${baseUrl}/api/rules/unknown`);
      assert.equal(missing.status, 404);
      assert.deepEqual(await missing.json(), {
        code: "NOT_FOUND",
        message: "The requested endpoint was not found.",
        requestId: "request-123",
      });
    }, { rules, isRuleSessionAuthorized: () => true });
  });
});

test("rejects malformed rule queries and unpaired sessions", async () => {
  await withRules(async (rules) => {
    await withConnector(async (baseUrl) => {
      const invalidFormat = await fetch(`${baseUrl}/api/rules?format=unsupported`);
      assert.equal(invalidFormat.status, 400);
      assert.deepEqual(await invalidFormat.json(), {
        code: "INVALID_REQUEST",
        message: "The rule query is invalid.",
        requestId: "request-123",
      });

      const tooLong = await fetch(`${baseUrl}/api/rules?q=${"x".repeat(201)}`);
      assert.equal(tooLong.status, 400);
    }, { rules, isRuleSessionAuthorized: () => true });

    await withConnector(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/rules`);
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), {
        code: "UNAUTHORIZED",
        message: "A paired session is required.",
        requestId: "request-123",
      });
    }, { rules, isRuleSessionAuthorized: () => false });
  });
});

test("fails closed by default and bootstraps a session with a scanned authorized root", async () => {
  await withRuleRoot(async (root) => {
    const connector = createConnectorServer({
      port: 0,
      requestId: () => "request-123",
      bootstrapToken: "bootstrap-123",
    });
    const port = await connector.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const unpaired = await fetch(`${baseUrl}/api/rules`);
      assert.equal(unpaired.status, 401);

      const bootstrap = await fetch(`${baseUrl}/api/bootstrap`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: "Bearer bootstrap-123",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ roots: [root] }),
      });
      assert.equal(bootstrap.status, 201);
      const body = await bootstrap.json() as { data: { roots: unknown[] } };
      const cookie = bootstrap.headers.get("set-cookie");
      assert.match(cookie ?? "", /^skillstudio_session=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Strict; Path=\/api; Max-Age=2592000$/);
      assert.equal(JSON.stringify(body).includes("sessionToken"), false);
      assert.equal(body.data.roots.length, 1);

      const rules = await fetch(`${baseUrl}/api/rules`, {
        headers: { Cookie: cookie!.split(";")[0]! },
      });
      assert.equal(rules.status, 200);
      const listed = (await rules.json() as { data: RuleSummary[] }).data;
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.fileName, "AGENTS.md");
      assert.equal(listed[0]?.summary, "# Bootstrap rules");
    } finally {
      await connector.close();
    }
  });
});

test("rejects unknown or repeated rule query parameters and malformed rule ids", async () => {
  await withRules(async (rules) => {
    await withConnector(async (baseUrl) => {
      for (const path of [
        "/api/rules?unknown=value",
        "/api/rules?q=one&q=two",
        "/api/rules?format=agents&format=skill",
      ]) {
        const response = await fetch(`${baseUrl}${path}`);
        assert.equal(response.status, 400);
      }

      const malformedId = await fetch(`${baseUrl}/api/rules/%ZZ`, { signal: AbortSignal.timeout(1_000) });
      assert.equal(malformedId.status, 400);
      assert.deepEqual(await malformedId.json(), {
        code: "INVALID_REQUEST",
        message: "The rule query is invalid.",
        requestId: "request-123",
      });
    }, { rules, isRuleSessionAuthorized: () => true });
  });
});

test("expires unused bootstrap credentials after sixty seconds using an injected monotonic clock", () => {
  let now = 0;
  const sessions = new RuleSessionStore("bootstrap-123", { now: () => now });
  const request = { headers: { authorization: "Bearer bootstrap-123" } } as never;

  now = 59_999;
  assert.equal(sessions.canBootstrap(request), true);
  now = 60_000;
  assert.equal(sessions.canBootstrap(request), false);
});

test("rolls back every bootstrap root when one root is invalid, leaving the credential retryable", async () => {
  await withRuleRoot(async (root) => {
    const connector = createConnectorServer({
      port: 0,
      requestId: () => "request-123",
      bootstrapToken: "bootstrap-123",
    });
    const port = await connector.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    const request = (roots: string[]) => fetch(`${baseUrl}/api/bootstrap`, {
      method: "POST",
      headers: {
        Authorization: "Bearer bootstrap-123",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ roots }),
    });
    try {
      const failed = await request([root, path.join(root, "missing")]);
      assert.equal(failed.status, 400);

      const retry = await request([root]);
      assert.equal(retry.status, 201);
      const body = await retry.json() as { data: { roots: unknown[] } };
      assert.equal(body.data.roots.length, 1);
    } finally {
      await connector.close();
    }
  });
});

test("does not roll back a root registered by an interleaved successful bootstrap", async () => {
  const firstRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-rollback-first-"));
  const secondRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-rollback-second-"));
  await writeFile(path.join(firstRoot, "AGENTS.md"), "first", "utf8");
  await writeFile(path.join(secondRoot, "AGENTS.md"), "second", "utf8");
  let enteredFailure!: () => void;
  let releaseFailure!: () => void;
  const failureEntered = new Promise<void>((resolve) => { enteredFailure = resolve; });
  const failureReleased = new Promise<void>((resolve) => { releaseFailure = resolve; });
  const invalidRoot = path.join(firstRoot, "missing");
  class InterleavedRepository extends RuleRepository {
    override async addRoot(inputPath: string) {
      if (inputPath === invalidRoot) {
        enteredFailure();
        await failureReleased;
        throw new Error("invalid root");
      }
      return super.addRoot(inputPath);
    }
  }
  const sessions = {
    reserveBootstrap: () => Symbol("reservation"),
    commitBootstrap: () => "session-token",
    abortBootstrap: () => undefined,
    isAuthorized: () => true,
  };
  const connector = createConnectorServer({
    port: 0,
    rules: new InterleavedRepository(),
    sessions: sessions as never,
    isRuleRootAuthorized: () => true,
  });
  const port = await connector.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const bootstrap = (roots: string[]) => fetch(`${baseUrl}/api/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ roots }),
  });
  try {
    const first = bootstrap([firstRoot, invalidRoot]);
    await failureEntered;
    const second = await bootstrap([secondRoot]);
    assert.equal(second.status, 201);
    releaseFailure();
    assert.equal((await first).status, 400);

    const listed = await fetch(`${baseUrl}/api/rules`, { headers: { Authorization: "Bearer session-token" } });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json() as { data: RuleSummary[] }).data.length, 1);
    assert.equal((await fetch(`${baseUrl}/api/rules`, { headers: { Authorization: "Bearer session-token" } })).status, 200);
  } finally {
    await connector.close();
    await rm(firstRoot, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
  }
});

test("reserves a bootstrap credential before scanning so a concurrent same-token request cannot register roots", async () => {
  const firstRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-reserve-first-"));
  const secondRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-reserve-second-"));
  await writeFile(path.join(firstRoot, "AGENTS.md"), "first", "utf8");
  await writeFile(path.join(secondRoot, "AGENTS.md"), "second", "utf8");
  let releaseScan!: () => void;
  const scanReleased = new Promise<void>((resolve) => { releaseScan = resolve; });
  let enteredScan!: () => void;
  const scanEntered = new Promise<void>((resolve) => { enteredScan = resolve; });
  class BlockingRepository extends RuleRepository {
    override async addRoot(inputPath: string) {
      const scan = await super.addRoot(inputPath);
      if (inputPath === firstRoot) {
        enteredScan();
        await scanReleased;
      }
      return scan;
    }
  }
  const repository = new BlockingRepository();
  const connector = createConnectorServer({ port: 0, rules: repository, bootstrapToken: "bootstrap-123" });
  const port = await connector.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const bootstrap = (roots: string[]) => fetch(`${baseUrl}/api/bootstrap`, {
    method: "POST",
    headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
    body: JSON.stringify({ roots }),
  });
  try {
    const first = bootstrap([firstRoot]);
    await scanEntered;
    const second = await bootstrap([secondRoot]);
    assert.equal(second.status, 401);
    assert.equal(repository.listRoots().some((root) => root.path === secondRoot), false);
    releaseScan();
    assert.equal((await first).status, 201);
  } finally {
    await connector.close();
    await rm(firstRoot, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
  }
});

test("aborts and rolls back roots when scanning crosses bootstrap expiry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-expired-bootstrap-"));
  await writeFile(path.join(root, "AGENTS.md"), "expired", "utf8");
  let now = 0;
  class ExpiringRepository extends RuleRepository {
    override async addRoot(inputPath: string) {
      const scan = await super.addRoot(inputPath);
      now = 60_000;
      return scan;
    }
  }
  const repository = new ExpiringRepository();
  const connector = createConnectorServer({
    port: 0,
    rules: repository,
    sessions: new RuleSessionStore("bootstrap-123", { now: () => now }),
  });
  const port = await connector.listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, {
      method: "POST",
      headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
      body: JSON.stringify({ roots: [root] }),
    });
    assert.equal(response.status, 401);
    assert.equal(repository.listRoots().length, 0);
  } finally {
    await connector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("returns a JSON NOT_FOUND error for missing paths", async () => {
  await withConnector(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/missing`);

    assert.equal(response.status, 404);
    assertSafeJsonHeaders(response);
    assert.deepEqual(await response.json(), {
      code: "NOT_FOUND",
      message: "The requested endpoint was not found.",
      requestId: "request-123",
    });
  });
});

test("returns NOT_FOUND for non-GET requests with safe JSON headers", async () => {
  await withConnector(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`, { method: "POST" });

    assert.equal(response.status, 404);
    assertSafeJsonHeaders(response);
    assert.deepEqual(await response.json(), {
      code: "NOT_FOUND",
      message: "The requested endpoint was not found.",
      requestId: "request-123",
    });
  });
});

test("returns a safe JSON error when injected harness discovery fails", async () => {
  const connector = createConnectorServer({
    port: 0,
    requestId: () => "request-123",
    discoverHarnesses: async () => {
      throw new Error("unavailable");
    },
  });
  const port = await connector.listen();

  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/harnesses`);

    assert.equal(response.status, 500);
    assertSafeJsonHeaders(response);
    assert.deepEqual(await response.json(), {
      code: "INTERNAL",
      message: "The connector could not load harness status.",
      requestId: "request-123",
    });
  } finally {
    await connector.close();
  }
});

test("binds its listening socket to IPv4 loopback only", async () => {
  const connector = createConnectorServer({
    port: 0,
    discoverHarnesses: async () => reports,
  });

  await connector.listen();
  try {
    assert.equal(connector.address().address, "127.0.0.1");
  } finally {
    await connector.close();
  }
});

test("sync routes require a paired session and both authorized roots before reading source content", async () => {
  await withRules(async (rules, _summaries, source) => {
    const targetRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-http-sync-target-"));
    try {
      const target = await rules.addRoot(targetRoot);
      const request = syncRequest(source, target.root.id);
      await withConnector(async (baseUrl) => {
        for (const route of ["/api/sync/previews", "/api/sync/previews/missing/confirm", "/api/sync/records"]) {
          const response = route.endsWith("records")
            ? await fetch(`${baseUrl}${route}`)
            : await postSync(baseUrl, route, route.endsWith("confirm") ? { previewId: "missing" } : request);
          assert.equal(response.status, 401);
        }
      }, { rules });

      const allowedRoots = new Set([target.root.id]);
      const getRule = rules.getRule.bind(rules);
      let sourceReads = 0;
      rules.getRule = async (ruleId) => { sourceReads++; return getRule(ruleId); };
      await withConnector(async (baseUrl) => {
        const deniedSource = await postSync(baseUrl, "/api/sync/previews", request);
        assert.equal(deniedSource.status, 403);
        assert.equal((await deniedSource.json() as { code: string }).code, "PATH_OUTSIDE_ROOT");
        allowedRoots.clear();
        allowedRoots.add(source.rootId);
        const deniedTarget = await postSync(baseUrl, "/api/sync/previews", request);
        assert.equal(deniedTarget.status, 403);
        assert.equal(sourceReads, 0);
      }, syncSessionOptions(rules, allowedRoots));
    } finally {
      await rm(targetRoot, { recursive: true, force: true });
    }
  });
});

test("sync preview, confirmation and records succeed within one session", async () => {
  await withRules(async (rules, _summaries, source) => {
    const allowedRoots = new Set([source.rootId]);
    await withConnector(async (baseUrl) => {
      const previewResponse = await postSync(baseUrl, "/api/sync/previews", syncRequest(source, source.rootId));
      assert.equal(previewResponse.status, 201);
      assertSafeJsonHeaders(previewResponse);
      const preview = (await previewResponse.json() as { data: SyncPreview }).data;
      assert.equal(preview.canConfirm, true);
      assert.equal(preview.content, source.content);

      const confirmed = await postSync(baseUrl, `/api/sync/previews/${preview.previewId}/confirm`, { previewId: preview.previewId });
      assert.equal(confirmed.status, 200);
      const record = (await confirmed.json() as { data: SyncRecord }).data;
      assert.equal(record.status, "created");
      assert.equal(await readFile(path.join(rules.listRoots()[0]!.path, "synced", "AGENTS.md"), "utf8"), source.content);

      const records = await fetch(`${baseUrl}/api/sync/records`, { headers: syncHeaders() });
      assert.equal(records.status, 200);
      assert.deepEqual((await records.json() as { data: SyncRecord[] }).data, [record]);
      const otherRecords = await fetch(`${baseUrl}/api/sync/records`, { headers: syncHeaders("session-b") });
      assert.deepEqual((await otherRecords.json() as { data: SyncRecord[] }).data, []);
      const replay = await postSync(baseUrl, `/api/sync/previews/${preview.previewId}/confirm`, { previewId: preview.previewId });
      assert.equal(replay.status, 404);
    }, syncSessionOptions(rules, allowedRoots));
  });
});

test("sync rejects malformed and oversized bodies and permits confirmation body only with matching previewId", async () => {
  await withRules(async (rules, _summaries, source) => {
    await withConnector(async (baseUrl) => {
      const request = syncRequest(source, source.rootId);
      for (const bad of [{ ...request, content: "injected" }, { ...request, targetFormat: "invalid" }, { ...request, targetDirectory: 1 }, [], null]) {
        const response = await postSync(baseUrl, "/api/sync/previews", bad);
        assert.equal(response.status, 400);
      }
      const malformed = await fetch(`${baseUrl}/api/sync/previews`, { method: "POST", headers: syncHeaders(), body: "{" });
      assert.equal(malformed.status, 400);
      const oversized = await postSync(baseUrl, "/api/sync/previews", { ...request, padding: "x".repeat(70_000) });
      assert.equal(oversized.status, 413);
      const outside = await postSync(baseUrl, "/api/sync/previews", { ...request, targetDirectory: "../outside" });
      assert.equal(outside.status, 403);
      assert.equal((await outside.json() as { code: string }).code, "PATH_OUTSIDE_ROOT");
      const missingSource = await postSync(baseUrl, "/api/sync/previews", { ...request, sourceRuleId: "missing" });
      assert.equal(missingSource.status, 404);

      const created = await postSync(baseUrl, "/api/sync/previews", request);
      assert.equal(created.status, 201);
      const previewId = (await created.json() as { data: SyncPreview }).data.previewId;
      for (const bad of [{ previewId, content: "injected" }, { previewId, targetPath: "elsewhere" }, { previewId: "wrong" }, {}, null]) {
        const response = await postSync(baseUrl, `/api/sync/previews/${previewId}/confirm`, bad);
        assert.equal(response.status, 400);
      }
      const malformedId = await postSync(baseUrl, "/api/sync/previews/%ZZ/confirm", { previewId });
      assert.equal(malformedId.status, 400);
      const confirm = await postSync(baseUrl, `/api/sync/previews/${previewId}/confirm`, { previewId });
      assert.equal(confirm.status, 200);
    }, syncSessionOptions(rules, new Set([source.rootId])));
  });
});

test("restores authorized browser sessions and roots across connector restarts without exposing tokens", async () => {
  await withRuleRoot(async (root) => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "skillstudio-http-state-"));
    try {
      const create = () => createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123", stateStore: new ConnectorStateStore(dataDirectory) });
      const first = create();
      await first.restore();
      const firstPort = await first.listen();
      const baseUrl = `http://127.0.0.1:${firstPort}`;
      const bootstrapped = await fetch(`${baseUrl}/api/bootstrap`, {
        method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
        body: JSON.stringify({ roots: [root] }),
      });
      assert.equal(bootstrapped.status, 201);
      const cookie = bootstrapped.headers.get("set-cookie")!.split(";")[0]!;
      const plaintextToken = cookie.slice("skillstudio_session=".length);
      const durableState = await readFile(path.join(dataDirectory, "connector-state.json"), "utf8");
      assert.equal(durableState.includes(plaintextToken), false);
      assert.equal(durableState.includes("bootstrap-123"), false);
      const initialData = (await bootstrapped.json() as { data: { roots: { id: string }[] } }).data;
      const initialSession = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookie } });
      assert.deepEqual((await initialSession.json() as { data: { roots: { id: string }[] } }).data.roots, initialData.roots);
      const duplicateCookie = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: `${cookie}; ${cookie}` } });
      assert.equal(duplicateCookie.status, 401);
      const source = (await fetch(`${baseUrl}/api/rules`, { headers: { Cookie: cookie } }).then((response) => response.json()) as { data: RuleSummary[] }).data[0]!;
      const previewResponse = await fetch(`${baseUrl}/api/sync/previews`, {
        method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRuleId: source.id, sourceVersion: source.contentVersion,
          targetRootId: source.rootId, targetDirectory: "saved-sync", targetFormat: "agents" }),
      });
      const preview = (await previewResponse.json() as { data: SyncPreview }).data;
      const confirmation = await fetch(`${baseUrl}/api/sync/previews/${preview.previewId}/confirm`, {
        method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ previewId: preview.previewId }),
      });
      assert.equal(confirmation.status, 200);
      const ephemeralResponse = await fetch(`${baseUrl}/api/sync/previews`, {
        method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRuleId: source.id, sourceVersion: source.contentVersion,
          targetRootId: source.rootId, targetDirectory: "ephemeral-sync", targetFormat: "agents" }),
      });
      const ephemeralPreview = (await ephemeralResponse.json() as { data: SyncPreview }).data;
      await first.close();

      const restarted = create();
      await restarted.restore();
      const restartedPort = await restarted.listen();
      try {
        const restoredSession = await fetch(`http://127.0.0.1:${restartedPort}/api/session`, { headers: { Cookie: cookie } });
        assert.equal(restoredSession.status, 200);
        const restoredRoots = (await restoredSession.json() as { data: { roots: { id: string }[] } }).data.roots;
        assert.deepEqual(restoredRoots, initialData.roots);
        const restoredRules = await fetch(`http://127.0.0.1:${restartedPort}/api/rules`, { headers: { Cookie: cookie } });
        assert.equal(restoredRules.status, 200);
        assert.equal((await restoredRules.json() as { data: RuleSummary[] }).data.length, 2);
        const restoredHistory = await fetch(`http://127.0.0.1:${restartedPort}/api/sync/records`, { headers: { Cookie: cookie } });
        assert.equal(restoredHistory.status, 200);
        assert.equal((await restoredHistory.json() as { data: SyncRecord[] }).data.length, 1);
        const stalePreview = await fetch(`http://127.0.0.1:${restartedPort}/api/sync/previews/${ephemeralPreview.previewId}/confirm`, {
          method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ previewId: ephemeralPreview.previewId }),
        });
        assert.equal(stalePreview.status, 404);
      } finally { await restarted.close(); }
    } finally { await rm(dataDirectory, { recursive: true, force: true }); }
  });
});

test("keeps restored rule roots isolated when a different session pairs after restart", async () => {
  const firstRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-isolation-first-"));
  const secondRoot = await mkdtemp(path.join(tmpdir(), "skillstudio-isolation-second-"));
  const dataDirectory = await mkdtemp(path.join(tmpdir(), "skillstudio-http-isolation-state-"));
  await writeFile(path.join(firstRoot, "AGENTS.md"), "FIRST ROOT SECRET", "utf8");
  await writeFile(path.join(secondRoot, "AGENTS.md"), "SECOND ROOT SECRET", "utf8");
  try {
    const firstRules = new RuleRepository();
    const first = createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123", stateStore: new ConnectorStateStore(dataDirectory), rules: firstRules });
    await first.restore();
    const firstPort = await first.listen();
    const firstUrl = `http://127.0.0.1:${firstPort}`;
    const pairA = await fetch(`${firstUrl}/api/bootstrap`, {
      method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
      body: JSON.stringify({ roots: [firstRoot] }),
    });
    assert.equal(pairA.status, 201);
    const cookieA = pairA.headers.get("set-cookie")!.split(";")[0]!;
    const ruleA = (await fetch(`${firstUrl}/api/rules`, { headers: { Cookie: cookieA } }).then((r) => r.json()) as { data: RuleSummary[] }).data[0]!;
    await first.close();

    const secondRules = new RuleRepository();
    const second = createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123", stateStore: new ConnectorStateStore(dataDirectory), rules: secondRules });
    await second.restore();
    const secondPort = await second.listen();
    const secondUrl = `http://127.0.0.1:${secondPort}`;
    try {
      const pairB = await fetch(`${secondUrl}/api/bootstrap`, {
        method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
        body: JSON.stringify({ roots: [secondRoot] }),
      });
      assert.equal(pairB.status, 201);
      const cookieB = pairB.headers.get("set-cookie")!.split(";")[0]!;
      const ruleB = (await fetch(`${secondUrl}/api/rules`, { headers: { Cookie: cookieB } }).then((r) => r.json()) as { data: RuleSummary[] }).data[0]!;

      let detailReads = 0;
      const getRule = secondRules.getRule.bind(secondRules);
      secondRules.getRule = async (id) => { detailReads += 1; return getRule(id); };

      const listB = await fetch(`${secondUrl}/api/rules`, { headers: { Cookie: cookieB } });
      assert.equal(listB.status, 200);
      assert.deepEqual((await listB.json() as { data: RuleSummary[] }).data.map(({ id }) => id), [ruleB.id]);
      const foreignDetail = await fetch(`${secondUrl}/api/rules/${ruleA.id}`, { headers: { Cookie: cookieB } });
      assert.equal(foreignDetail.status, 404);
      assert.equal(await foreignDetail.text().then((body) => body.includes("FIRST ROOT SECRET")), false);
      assert.equal(detailReads, 0, "foreign rule must be rejected before getRule reads file content");

      const listA = await fetch(`${secondUrl}/api/rules`, { headers: { Cookie: cookieA } });
      assert.equal(listA.status, 200);
      assert.deepEqual((await listA.json() as { data: RuleSummary[] }).data.map(({ id }) => id), [ruleA.id]);
      const ownDetail = await fetch(`${secondUrl}/api/rules/${ruleA.id}`, { headers: { Cookie: cookieA } });
      assert.equal(ownDetail.status, 200);
      assert.equal((await ownDetail.text()).includes("FIRST ROOT SECRET"), true);
    } finally { await second.close(); }
  } finally {
    await rm(firstRoot, { recursive: true, force: true });
    await rm(secondRoot, { recursive: true, force: true });
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("re-pairs a selected restored root after restart, rotates its cookie and keeps sync history", async () => {
  await withRuleRoot(async (root) => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "skillstudio-http-repair-state-"));
    try {
      const create = () => createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123", stateStore: new ConnectorStateStore(dataDirectory) });
      const first = create();
      await first.restore();
      const firstPort = await first.listen();
      const firstUrl = `http://127.0.0.1:${firstPort}`;
      const initialPair = await fetch(`${firstUrl}/api/bootstrap`, {
        method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
        body: JSON.stringify({ roots: [root] }),
      });
      assert.equal(initialPair.status, 201);
      const oldCookie = initialPair.headers.get("set-cookie")!.split(";")[0]!;
      const originalRoot = (await initialPair.json() as { data: { roots: { id: string }[] } }).data.roots[0]!;
      const source = (await fetch(`${firstUrl}/api/rules`, { headers: { Cookie: oldCookie } }).then((response) => response.json()) as { data: RuleSummary[] }).data[0]!;
      const previewResponse = await fetch(`${firstUrl}/api/sync/previews`, {
        method: "POST", headers: { Cookie: oldCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRuleId: source.id, sourceVersion: source.contentVersion,
          targetRootId: source.rootId, targetDirectory: "repair-history", targetFormat: "agents" }),
      });
      const preview = (await previewResponse.json() as { data: SyncPreview }).data;
      const confirmed = await fetch(`${firstUrl}/api/sync/previews/${preview.previewId}/confirm`, {
        method: "POST", headers: { Cookie: oldCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ previewId: preview.previewId }),
      });
      assert.equal(confirmed.status, 200);
      const originalHistory = (await fetch(`${firstUrl}/api/sync/records`, { headers: { Cookie: oldCookie } }).then((response) => response.json()) as { data: SyncRecord[] }).data;
      assert.equal(originalHistory.length, 1);
      const oldSessionId = (await new ConnectorStateStore(dataDirectory).load()).sessions[0]!.id;
      await first.close();

      const restarted = create();
      await restarted.restore();
      const restartedPort = await restarted.listen();
      const restartedUrl = `http://127.0.0.1:${restartedPort}`;
      try {
        const rePair = await fetch(`${restartedUrl}/api/bootstrap`, {
          method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
          body: JSON.stringify({ roots: [root] }),
        });
        assert.equal(rePair.status, 201);
        const newCookie = rePair.headers.get("set-cookie")!.split(";")[0]!;
        const rePairedRoot = (await rePair.json() as { data: { roots: { id: string }[] } }).data.roots[0]!;
        assert.deepEqual(rePairedRoot, originalRoot);
        assert.notEqual(newCookie, oldCookie);
        assert.equal((await fetch(`${restartedUrl}/api/session`, { headers: { Cookie: oldCookie } })).status, 401);
        const newHistoryResponse = await fetch(`${restartedUrl}/api/sync/records`, { headers: { Cookie: newCookie } });
        assert.equal(newHistoryResponse.status, 200);
        const newHistory = (await newHistoryResponse.json() as { data: SyncRecord[] }).data;
        assert.equal(newHistory.length, originalHistory.length);
        assert.deepEqual(newHistory[0], { ...originalHistory[0], source: { ...originalHistory[0]!.source, title: "" } });
        const persisted = await new ConnectorStateStore(dataDirectory).load();
        assert.equal(persisted.sessions.length, 1);
        assert.equal(persisted.sessions[0]!.id, oldSessionId);
        assert.equal(persisted.sessions[0]!.rootIds.includes(originalRoot.id), true);
      } finally { await restarted.close(); }
    } finally { await rm(dataDirectory, { recursive: true, force: true }); }
  });
});

test("rejects a re-pair when a selected restored root has changed filesystem identity", async () => {
  await withRuleRoot(async (root) => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "skillstudio-http-repair-identity-"));
    try {
      const create = () => createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123", stateStore: new ConnectorStateStore(dataDirectory) });
      const first = create();
      await first.restore();
      const firstPort = await first.listen();
      const initialPair = await fetch(`http://127.0.0.1:${firstPort}/api/bootstrap`, {
        method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
        body: JSON.stringify({ roots: [root] }),
      });
      assert.equal(initialPair.status, 201);
      const cookie = initialPair.headers.get("set-cookie")!.split(";")[0]!;
      await first.close();

      const restarted = create();
      await restarted.restore();
      const movedRoot = `${root}-old`;
      await rename(root, movedRoot);
      await import("node:fs/promises").then(({ mkdir }) => mkdir(root));
      const port = await restarted.listen();
      try {
        const refused = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, {
          method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
          body: JSON.stringify({ roots: [root] }),
        });
        assert.equal(refused.status, 400);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/session`, { headers: { Cookie: cookie } })).status, 200);
      } finally {
        await restarted.close();
        await rm(movedRoot, { recursive: true, force: true });
      }
    } finally { await rm(dataDirectory, { recursive: true, force: true }); }
  });
});

test("treats a changed root selected after restart as new authorization without restoring its old history", async () => {
  await withRuleRoot(async (root) => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "skillstudio-http-repair-replaced-root-"));
    try {
      const create = () => createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123", stateStore: new ConnectorStateStore(dataDirectory) });
      const first = create();
      await first.restore();
      const firstPort = await first.listen();
      const firstUrl = `http://127.0.0.1:${firstPort}`;
      const initialPair = await fetch(`${firstUrl}/api/bootstrap`, {
        method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
        body: JSON.stringify({ roots: [root] }),
      });
      const oldCookie = initialPair.headers.get("set-cookie")!.split(";")[0]!;
      const oldState = await new ConnectorStateStore(dataDirectory).load();
      const oldRootId = oldState.roots[0]!.id;
      await first.close();

      const movedRoot = `${root}-old`;
      await rename(root, movedRoot);
      await import("node:fs/promises").then(({ mkdir, writeFile }) => mkdir(root).then(() => writeFile(path.join(root, "AGENTS.md"), "# Replacement rules")));
      const restarted = create();
      await restarted.restore();
      const afterRestore = await new ConnectorStateStore(dataDirectory).load();
      assert.deepEqual(afterRestore.roots, []);
      assert.deepEqual(afterRestore.sessions, []);
      assert.deepEqual(afterRestore.syncRecords, []);
      const port = await restarted.listen();
      try {
        const newlyAuthorized = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, {
          method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
          body: JSON.stringify({ roots: [root] }),
        });
        assert.equal(newlyAuthorized.status, 201);
        const newCookie = newlyAuthorized.headers.get("set-cookie")!.split(";")[0]!;
        const newRoot = (await newlyAuthorized.json() as { data: { roots: { id: string }[] } }).data.roots[0]!;
        assert.notEqual(newRoot.id, oldRootId);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/session`, { headers: { Cookie: oldCookie } })).status, 401);
        const history = await fetch(`http://127.0.0.1:${port}/api/sync/records`, { headers: { Cookie: newCookie } });
        assert.deepEqual((await history.json() as { data: SyncRecord[] }).data, []);
      } finally { await restarted.close(); }
    } finally {
      await rm(`${root}-old`, { recursive: true, force: true });
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });
});

test("rolls back and reconciles a bootstrap when persistence commits then reports failure", async () => {
  await withRuleRoot(async (root) => {
    const dataDirectory = await mkdtemp(path.join(tmpdir(), "skillstudio-bootstrap-persist-fail-"));
    class FailAfterFirstCommitStore extends ConnectorStateStore {
      private fail = true;
      override async update(transform: Parameters<ConnectorStateStore["update"]>[0]): Promise<void> {
        await super.update(transform);
        if (this.fail) { this.fail = false; throw new Error("injected post-rename fsync failure"); }
      }
    }
    const stateStore = new FailAfterFirstCommitStore(dataDirectory);
    const rules = new RuleRepository();
    const connector = createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123", stateStore, rules });
    await connector.restore();
    const port = await connector.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    const bootstrap = () => fetch(`${baseUrl}/api/bootstrap`, {
      method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
      body: JSON.stringify({ roots: [root] }),
    });
    try {
      const failed = await bootstrap();
      assert.equal(failed.status, 503);
      assert.deepEqual(rules.listRoots(), []);
      assert.deepEqual(await stateStore.load(), { roots: [], sessions: [], syncRecords: [] });
      const retry = await bootstrap();
      assert.equal(retry.status, 201);
      assert.equal(rules.listRoots().length, 1);
    } finally {
      await connector.close();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });
});

test("accepts tool-rule as a read-only rule list filter", async () => {
  await withConnector(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/rules?format=tool-rule`, { headers: syncHeaders() });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { data: unknown[] }).data, []);
  }, { isRuleSessionAuthorized: () => true });
});

test("create and sync endpoints reject tool-rule as a writable format", async () => {
  await withRules(async (_rules, _summaries, source) => {
    await withConnector(async (baseUrl) => {
      const create = await fetch(`${baseUrl}/api/rules`, { method: "POST", headers: syncHeaders(), body: JSON.stringify({
        rootId: source.rootId, relativeDirectory: "new", format: "tool-rule", content: "# Native rule",
      }) });
      assert.equal(create.status, 400);

      const target = await postSync(baseUrl, "/api/sync/previews", {
        ...syncRequest(source, source.rootId), targetFormat: "tool-rule",
      });
      assert.equal(target.status, 400);
    }, { ...syncSessionOptions(_rules, new Set([source.rootId])), isRuleSessionAuthorized: () => true, isRuleRootAuthorized: () => true });
  });
});

test("sync binds previews to sessions, reauthorizes roots on confirm and redacts conflict errors", async () => {
  await withRules(async (rules, _summaries, source) => {
    const allowedRoots = new Set([source.rootId]);
    await withConnector(async (baseUrl) => {
      const create = async () => {
        const response = await postSync(baseUrl, "/api/sync/previews", syncRequest(source, source.rootId));
        assert.equal(response.status, 201);
        return (await response.json() as { data: SyncPreview }).data.previewId;
      };
      const foreignId = await create();
      const foreign = await postSync(baseUrl, `/api/sync/previews/${foreignId}/confirm`, { previewId: foreignId }, "session-b");
      assert.equal(foreign.status, 404);

      const revokedId = await create();
      const getRule = rules.getRule.bind(rules);
      let confirmSourceReads = 0;
      rules.getRule = async (id) => { confirmSourceReads++; return getRule(id); };
      allowedRoots.clear();
      const revoked = await postSync(baseUrl, `/api/sync/previews/${revokedId}/confirm`, { previewId: revokedId });
      assert.equal(revoked.status, 403);
      assert.equal(confirmSourceReads, 0, "revoked source root must be rejected before reading its body");
      rules.getRule = getRule;
      allowedRoots.add(source.rootId);

      const conflictId = await create();
      const rootPath = rules.listRoots()[0]!.path;
      await mkdir(path.join(rootPath, "synced"), { recursive: true });
      await writeFile(path.join(rootPath, "synced", "AGENTS.md"), "SECRET CONFLICT CONTENT", "utf8");
      const conflict = await postSync(baseUrl, `/api/sync/previews/${conflictId}/confirm`, { previewId: conflictId });
      assert.equal(conflict.status, 409);
      const body = await conflict.text();
      assert.equal(body.includes("SECRET CONFLICT CONTENT"), false);
      assert.equal((JSON.parse(body) as { code: string }).code, "CONFLICT");
      assert.equal((JSON.parse(body) as { currentVersion: string }).currentVersion, createHash("sha256").update("SECRET CONFLICT CONTENT").digest("hex"));
      assert.equal(await readFile(path.join(rootPath, "synced", "AGENTS.md"), "utf8"), "SECRET CONFLICT CONTENT");
    }, syncSessionOptions(rules, allowedRoots));
  });
});

test("sync maps expired and unsupported filesystem failures without exposing repository messages", async () => {
  await withRules(async (rules, _summaries, source) => {
    let now = 0;
    const sync = new RuleSyncService(rules, { now: () => now });
    await withConnector(async (baseUrl) => {
      const create = async () => {
        const response = await postSync(baseUrl, "/api/sync/previews", syncRequest(source, source.rootId));
        assert.equal(response.status, 201);
        return (await response.json() as { data: SyncPreview }).data.previewId;
      };
      const expiredId = await create();
      now = 300_000;
      const expired = await postSync(baseUrl, `/api/sync/previews/${expiredId}/confirm`, { previewId: expiredId });
      assert.equal(expired.status, 410);
      assert.equal((await expired.json() as { code: string }).code, "PREVIEW_EXPIRED");

      const unsupportedId = await create();
      rules.writeSyncTarget = async () => {
        throw new RuleRepositoryError("UNSUPPORTED_FILESYSTEM", "SECRET RULE BODY from repository");
      };
      const unsupported = await postSync(baseUrl, `/api/sync/previews/${unsupportedId}/confirm`, { previewId: unsupportedId });
      assert.equal(unsupported.status, 422);
      const responseBody = await unsupported.text();
      assert.equal((JSON.parse(responseBody) as { code: string }).code, "UNSUPPORTED_FILESYSTEM");
      assert.equal(responseBody.includes("SECRET RULE BODY"), false);
      const records = await fetch(`${baseUrl}/api/sync/records`, { headers: syncHeaders() });
      const recordsBody = await records.text();
      assert.equal((JSON.parse(recordsBody) as { data: SyncRecord[] }).data[0]?.errorCode, "UNSUPPORTED_FILESYSTEM");
      assert.equal(recordsBody.includes("SECRET RULE BODY"), false);
    }, { ...syncSessionOptions(rules, new Set([source.rootId])), sync });
  });
});

test("sync returns a blocked preview when conversion lacks required Skill metadata", async () => {
  await withRules(async (rules, _summaries, source) => {
    await withConnector(async (baseUrl) => {
      const response = await postSync(baseUrl, "/api/sync/previews", {
        ...syncRequest(source, source.rootId), targetFormat: "skill",
      });
      assert.equal(response.status, 201);
      const preview = (await response.json() as { data: SyncPreview }).data;
      assert.equal(preview.canConfirm, false);
      assert.equal(preview.warnings.some((warning) => warning.kind === "blocking"), true);
      const confirm = await postSync(baseUrl, `/api/sync/previews/${preview.previewId}/confirm`, { previewId: preview.previewId });
      assert.equal(confirm.status, 404);
    }, syncSessionOptions(rules, new Set([source.rootId])));
  });
});

test("sync uses bootstrap issued session identity and root authorization", async () => {
  await withRuleRoot(async (root) => {
    const connector = createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123" });
    const port = await connector.listen();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const bootstrapped = await postSync(baseUrl, "/api/bootstrap", { roots: [root] }, "bootstrap-123");
      assert.equal(bootstrapped.status, 201);
      const bootstrappedData = (await bootstrapped.json() as { data: { roots: { id: string }[] } }).data;
      const headers = { Cookie: bootstrapped.headers.get("set-cookie")!.split(";")[0]!, "Content-Type": "application/json" };
      const listed = await fetch(`${baseUrl}/api/rules`, { headers });
      const source = (await listed.json() as { data: RuleSummary[] }).data[0]!;
      const previewResponse = await fetch(`${baseUrl}/api/sync/previews`, {
        method: "POST", headers, body: JSON.stringify({
          sourceRuleId: source.id, sourceVersion: source.contentVersion,
          targetRootId: bootstrappedData.roots[0]!.id, targetDirectory: "synced", targetFormat: "agents",
        }),
      });
      assert.equal(previewResponse.status, 201);
      const preview = (await previewResponse.json() as { data: SyncPreview }).data;
      const confirmed = await fetch(`${baseUrl}/api/sync/previews/${preview.previewId}/confirm`, {
        method: "POST", headers, body: JSON.stringify({ previewId: preview.previewId }),
      });
      assert.equal(confirmed.status, 200);
      assert.equal(await readFile(path.join(root, "synced", "AGENTS.md"), "utf8"), "# Bootstrap rules\n\nRead from an authorized root.");
    } finally {
      await connector.close();
    }
  });
});

async function withSuggestedRoots(run: (baseUrl: string, rules: RuleRepository, home: string) => Promise<void>, sessions = new RuleSessionStore("bootstrap-123")): Promise<void> {
  const home = await mkdtemp(path.join(tmpdir(), "skillstudio-suggested-home-"));
  const rules = new RuleRepository();
  try {
    for (const directory of [".claude", ".codex", ".agents"]) await mkdir(path.join(home, directory));
    await mkdir(path.join(home, ".claude", "rules"));
    await writeFile(path.join(home, ".claude", "rules", "security.md"), "# Security\nKeep secrets private.");
    await writeFile(path.join(home, ".claude", "AGENTS.md"), "must not appear in Claude profile");
    await writeFile(path.join(home, ".codex", "AGENTS.md"), "# Codex rules");
    await withConnector((baseUrl) => run(baseUrl, rules, home), { rules, sessions, homeDirectory: home, claudeConfigDirectory: "" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const suggestionLookup = (baseUrl: string, token = "bootstrap-123") => fetch(`${baseUrl}/api/root-suggestions`, {
  method: "POST", headers: { Authorization: `Bearer ${token}` },
});

const pairSuggestedRoots = (baseUrl: string, body: unknown) => fetch(`${baseUrl}/api/bootstrap`, {
  method: "POST", headers: { Authorization: "Bearer bootstrap-123", "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

test("test_root_suggestions_require_unused_bootstrap_token", async () => {
  await withSuggestedRoots(async (baseUrl, rules, home) => {
    assert.equal((await fetch(`${baseUrl}/api/root-suggestions`, { method: "POST" })).status, 401);
    assert.equal((await suggestionLookup(baseUrl, "wrong-token")).status, 401);
    const response = await suggestionLookup(baseUrl);
    assert.equal(response.status, 200);
    assertSafeJsonHeaders(response);
    const candidates = (await response.json() as { data: RuleRootSuggestion[] }).data;
    assert.deepEqual(candidates.map(({ id, available }) => ({ id, available })), [
      { id: "claude-config", available: true },
      { id: "codex-config", available: true },
      { id: "agent-skills", available: true },
      { id: "trae-user-rules", available: false },
      { id: "workbuddy-config", available: false },
      { id: "deepseek-harness-config", available: false },
    ]);
    assert.equal(rules.listRoots().length, 0);
    assert.equal((await pairSuggestedRoots(baseUrl, { roots: [path.join(home, ".codex")] })).status, 201);
    assert.equal((await suggestionLookup(baseUrl)).status, 401);
  });
  let now = 0;
  const sessions = new RuleSessionStore("bootstrap-123", { now: () => now });
  now = 60_000;
  await withSuggestedRoots(async (baseUrl) => { assert.equal((await suggestionLookup(baseUrl)).status, 401); }, sessions);
});

test("test_root_suggestion_lookup_does_not_consume_token", async () => {
  await withSuggestedRoots(async (baseUrl) => {
    assert.equal((await suggestionLookup(baseUrl)).status, 200);
    assert.equal((await suggestionLookup(baseUrl)).status, 200);
    assert.equal((await pairSuggestedRoots(baseUrl, { roots: [], suggestionIds: ["claude-config"] })).status, 201);
  });
});

test("test_bootstrap_registers_only_selected_suggestion_ids", async () => {
  await withSuggestedRoots(async (baseUrl, rules, home) => {
    const response = await pairSuggestedRoots(baseUrl, { roots: [], suggestionIds: ["claude-config"] });
    assert.equal(response.status, 201);
    const data = (await response.json() as { data: { roots: { id: string; path: string }[] } }).data;
    assert.deepEqual(data.roots.map(({ path: rootPath }) => rootPath), [await realpath(path.join(home, ".claude"))]);
    assert.deepEqual(rules.listRules().map(({ relativePath }) => relativePath), ["rules/security.md"]);
    const listed = await fetch(`${baseUrl}/api/rules`, { headers: { Cookie: response.headers.get("set-cookie")!.split(";")[0]! } });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json() as { data: RuleSummary[] }).data.length, 1);
  });
});

test("test_bootstrap_rejects_unknown_or_duplicate_suggestion_ids_atomically", async () => {
  await withSuggestedRoots(async (baseUrl, rules, home) => {
    for (const suggestionIds of [["claude-config", "unknown"], ["claude-config", "claude-config"]]) {
      assert.equal((await pairSuggestedRoots(baseUrl, { roots: [path.join(home, ".codex")], suggestionIds })).status, 400);
      assert.deepEqual(rules.listRoots(), []);
    }
    assert.equal((await pairSuggestedRoots(baseUrl, { roots: [], suggestionIds: ["codex-config"] })).status, 201);
  });
});

test("test_bootstrap_rolls_back_when_suggestion_root_disappears", async () => {
  await withSuggestedRoots(async (baseUrl, rules, home) => {
    assert.equal((await suggestionLookup(baseUrl)).status, 200);
    await rm(path.join(home, ".codex"), { recursive: true });
    assert.equal((await pairSuggestedRoots(baseUrl, { roots: [], suggestionIds: ["claude-config", "codex-config"] })).status, 400);
    assert.deepEqual(rules.listRoots(), []);
    assert.deepEqual(rules.listRules(), []);
    assert.equal((await pairSuggestedRoots(baseUrl, { roots: [], suggestionIds: ["claude-config"] })).status, 201);
  });
});

test("bootstrap deduplicates canonical paths with the selected profile taking priority", async () => {
  await withSuggestedRoots(async (baseUrl, rules, home) => {
    const claude = path.join(home, ".claude");
    assert.equal((await pairSuggestedRoots(baseUrl, { roots: [claude, `${claude}${path.sep}.`], suggestionIds: ["claude-config"] })).status, 201);
    assert.equal(rules.listRoots().length, 1);
    assert.deepEqual(rules.listRules().map(({ relativePath }) => relativePath), ["rules/security.md"]);
  });
});

test("bootstrap rejects malformed or empty authorization requests and path overrides", async () => {
  await withSuggestedRoots(async (baseUrl, rules, home) => {
    for (const body of [
      { roots: [] }, { roots: [], suggestionIds: [] }, { roots: [], suggestionIds: "claude-config" },
      { roots: [], suggestionIds: [1] }, { roots: [1] }, { suggestionIds: ["claude-config"] },
      { roots: [], suggestionIds: ["claude-config"], path: home }, { roots: ["."] },
    ]) {
      assert.equal((await pairSuggestedRoots(baseUrl, body)).status, 400);
      assert.deepEqual(rules.listRoots(), []);
    }
  });
});

test("bootstrap reports overlapping roots safely and rolls back selected candidates", async () => {
  await withSuggestedRoots(async (baseUrl, rules, home) => {
    const response = await pairSuggestedRoots(baseUrl, { roots: [home], suggestionIds: ["claude-config"] });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      code: "INVALID_REQUEST", message: "授权目录重复或相互包含，请选择父目录或子目录中的一个", requestId: "request-123",
    });
    assert.deepEqual(rules.listRoots(), []);
    assert.equal((await pairSuggestedRoots(baseUrl, { roots: [home] })).status, 201);
  });
});

test("bootstrap rolls back earlier roots and the currently failing scan", async () => {
  await withRuleRoot(async (firstRoot) => withRuleRoot(async (failingRoot) => {
    class FailingScanRepository extends RuleRepository {
      override async scan(rootId: string) {
        const scan = await super.scan(rootId);
        if (scan.root.path === failingRoot) throw new Error("scan failed with private details");
        return scan;
      }
    }
    const rules = new FailingScanRepository();
    await withConnector(async (baseUrl) => {
      const response = await pairSuggestedRoots(baseUrl, { roots: [firstRoot, failingRoot] });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { code: "INVALID_REQUEST", message: "The rule query is invalid.", requestId: "request-123" });
      assert.deepEqual(rules.listRoots(), []);
      assert.deepEqual(rules.listRules(), []);
      assert.equal((await pairSuggestedRoots(baseUrl, { roots: [firstRoot] })).status, 201);
    }, { rules, sessions: new RuleSessionStore("bootstrap-123") });
  }));
});

test("bootstrap rolls back selected candidates on unreadable root entries and retries the same token", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "skillstudio-unreadable-candidate-"));
  t.after(async () => rm(home, { recursive: true, force: true }));
  const claude = path.join(home, ".claude");
  const codex = path.join(home, ".codex");
  await mkdir(claude);
  await mkdir(codex);
  await writeFile(path.join(claude, "CLAUDE.md"), "# Claude rules");
  await writeFile(path.join(codex, "AGENTS.md"), "# Codex rules");
  const canonicalCodex = await realpath(codex);
  let failRead = true;
  let earlierRuleId: string | undefined;
  const rules = new RuleRepository({ beforeReadDirectoryForTests: (directory) => {
    if (directory === canonicalCodex && failRead) {
      assert.equal(rules.listRoots().length, 2);
      assert.equal(rules.listRules().length, 1);
      earlierRuleId = rules.listRules()[0]!.id;
      throw new Error("injected root readdir failure with private details");
    }
  } });
  await withConnector(async (baseUrl) => {
    const body = { roots: [], suggestionIds: ["claude-config", "codex-config"] };
    const failed = await pairSuggestedRoots(baseUrl, body);
    assert.equal(failed.status, 400);
    assert.deepEqual(await failed.json(), { code: "INVALID_REQUEST", message: "The rule query is invalid.", requestId: "request-123" });
    assert.ok(earlierRuleId);
    assert.deepEqual(rules.listRoots(), []);
    assert.deepEqual(rules.listRules(), []);
    await assert.rejects(rules.getRule(earlierRuleId),
      (error: unknown) => error instanceof RuleRepositoryError && error.code === "NOT_FOUND");
    assert.equal((await suggestionLookup(baseUrl)).status, 200);
    failRead = false;
    const retried = await pairSuggestedRoots(baseUrl, body);
    assert.equal(retried.status, 201);
    const data = (await retried.json() as { data: { roots: { id: string }[] } }).data;
    assert.equal(data.roots.length, 2);
    assert.equal(rules.listRoots().length, 2);
    assert.equal(rules.listRules().length, 2);
    const sessionRules = await fetch(`${baseUrl}/api/rules`, { headers: { Cookie: retried.headers.get("set-cookie")!.split(";")[0]! } });
    assert.equal(sessionRules.status, 200);
    assert.equal((await sessionRules.json() as { data: RuleSummary[] }).data.length, 2);
    assert.equal((await pairSuggestedRoots(baseUrl, body)).status, 401);
  }, { rules, sessions: new RuleSessionStore("bootstrap-123"), homeDirectory: home, claudeConfigDirectory: "" });
});

test("bootstrap rejects candidate replacement after inspection without reading or authorizing the link target", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "skillstudio-candidate-swap-"));
  const target = await mkdtemp(path.join(tmpdir(), "skillstudio-unselected-target-"));
  const claude = path.join(home, ".claude");
  const codex = path.join(home, ".codex");
  await mkdir(claude);
  await mkdir(codex);
  await writeFile(path.join(target, "AGENTS.md"), "private unselected rule");
  let reads = 0;
  let replaced = false;
  class ReplacingRepository extends RuleRepository {
    override async addRoot(inputPath: string, profile: Parameters<RuleRepository["addRoot"]>[1] = "project") {
      if (profile === "codex-user") assert.equal(inputPath, codex);
      return super.addRoot(inputPath, profile);
    }
  }
  const rules = new ReplacingRepository({ beforeSecureOpenForTests: () => { reads += 1; } });
  try {
    await withConnector(async (baseUrl) => {
      const response = await pairSuggestedRoots(baseUrl, { roots: [], suggestionIds: ["claude-config", "codex-config"] });
      assert.equal(response.status, 400);
      assert.equal(replaced, true);
      assert.equal(reads, 0);
      assert.deepEqual(rules.listRoots(), []);
      assert.deepEqual(rules.listRules(), []);
      assert.equal((await pairSuggestedRoots(baseUrl, { roots: [], suggestionIds: ["claude-config"] })).status, 201);
    }, {
      rules, sessions: new RuleSessionStore("bootstrap-123"), homeDirectory: home, claudeConfigDirectory: "",
      afterCandidateInspectionForTests: async (candidatePath) => {
        if (candidatePath !== codex || replaced) return;
        replaced = true;
        await rename(codex, `${codex}-original`);
        await symlink(target, codex, "junction");
      },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});
