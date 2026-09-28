import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { type HarnessReport, type RuleDetail, type RuleSummary } from "@skillstudio/contracts";
import { createConnectorServer } from "../apps/connector/src/http/server.js";
import { RuleRepository } from "../apps/connector/src/rules/repository.js";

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
  options: { rules?: RuleRepository; isRuleSessionAuthorized?: () => boolean } = {},
): Promise<void> {
  const connector = createConnectorServer({
    port: 0,
    requestId: () => "request-123",
    discoverHarnesses: async () => reports,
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

function assertSafeJsonHeaders(response: Response): void {
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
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
