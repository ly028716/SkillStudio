import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { CapabilityFact, HarnessReport, RuleDetail, RuleSummary } from "@skillstudio/contracts";
import * as client from "../apps/web/src/api/client.js";
import * as statusScreen from "../apps/web/src/App.js";
import { createConnectorServer } from "../apps/connector/src/http/server.js";

const checkedAt = "2026-09-10T12:00:00.000Z";

function fact(
  key: CapabilityFact["key"],
  status: CapabilityFact["status"],
  summary: string,
  evidence: string[] = [],
): CapabilityFact {
  return { key, status, summary, evidence, checkedAt };
}

const reports: HarnessReport[] = [
  {
    schemaVersion: "2026-09-10",
    kind: "codex",
    displayName: "Codex",
    executablePath: "C:\\Tools\\codex.exe",
    detectedVersion: "0.153.4",
    facts: [
      fact("installation", "ready", "Codex CLI executable was found."),
      fact("version", "ready", "Codex CLI reports version 0.153.4."),
      fact("execution", "unknown", "Codex execution has not been verified by discovery."),
      fact("skillDiscovery", "unknown", "Codex skill discovery has not been verified by discovery."),
    ],
  },
  {
    schemaVersion: "2026-09-10",
    kind: "hermes",
    displayName: "Hermes Agent",
    executablePath: null,
    detectedVersion: "0.21.0",
    facts: [
      fact("installation", "blocked", "Hermes source checkout was found."),
      fact("version", "ready", "Hermes project version is 0.21.0."),
      fact("execution", "blocked", "Hermes execution is blocked by the Python runtime."),
      fact("skillDiscovery", "unknown", "Hermes skill discovery is not verified."),
    ],
  },
  {
    schemaVersion: "2026-09-10",
    kind: "deepseek",
    displayName: "DeepSeek Harness",
    executablePath: null,
    detectedVersion: "0.1.3-alpha.1",
    facts: [
      fact("installation", "unknown", "DeepSeek source checkout was verified for static compatibility diagnostics."),
      fact("version", "ready", "DeepSeek root package version is 0.1.3-alpha.1."),
      fact("execution", "unsupported", "DeepSeek execution is outside M0 scope."),
      fact("skillDiscovery", "unknown", "DeepSeek skill discovery is not verified."),
    ],
  },
];

const rules: RuleSummary[] = [{
  schemaVersion: "2026-09-10",
  id: "rule-123",
  rootId: "root-123",
  relativePath: "AGENTS.md",
  fileName: "AGENTS.md",
  format: "agents",
  title: "Review rules",
  summary: "Use review checklists.",
  contentVersion: "content-123",
  toolStatus: "generic",
}];
const rule: RuleDetail = { ...rules[0]!, content: "# Review rules\n\nUse review checklists." };

function response(body: unknown, ok = true): Response {
  return {
    ok,
    json: async () => body,
  } as Response;
}

function getHarnessReports(fetchImpl: typeof fetch, baseUrl: string): Promise<HarnessReport[]> {
  return client.getHarnessReports(fetchImpl, baseUrl);
}

function getRules(fetchImpl: typeof fetch, baseUrl: string, query?: { q?: string; format?: "skill" | "claude" | "agents" }): Promise<RuleSummary[]> {
  const get = (client as Record<string, unknown>).getRules;
  assert.equal(typeof get, "function", "expected getRules to be exported");
  return (get as (fetcher: typeof fetch, url: string, options?: typeof query) => Promise<RuleSummary[]>)(fetchImpl, baseUrl, query);
}

function getRule(fetchImpl: typeof fetch, baseUrl: string, id: string): Promise<RuleDetail> {
  const get = (client as Record<string, unknown>).getRule;
  assert.equal(typeof get, "function", "expected getRule to be exported");
  return (get as (fetcher: typeof fetch, url: string, ruleId: string) => Promise<RuleDetail>)(fetchImpl, baseUrl, id);
}

function assertUnavailable(error: unknown): boolean {
  assert.ok(error instanceof client.ConnectorUnavailableError);
  assert.equal(error.message, "无法连接本地连接器");
  return true;
}

test("returns reports from the versioned Connector envelope", async () => {
  let request: { url: string; init: RequestInit | undefined } | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    request = { url: String(input), init };
    return response({
      schemaVersion: "2026-09-10",
      requestId: "request-123",
      data: reports,
    });
  };

  const result = await getHarnessReports(fetchImpl, "http://127.0.0.1:4317");

  assert.deepEqual(result, reports);
  assert.deepEqual(request, {
    url: "http://127.0.0.1:4317/api/harnesses",
    init: { headers: { Accept: "application/json" } },
  });
});

test("rejects non-success Connector responses", async () => {
  await assert.rejects(
    getHarnessReports(async () => response({ code: "INTERNAL" }, false), "http://127.0.0.1:4317"),
    client.ConnectorUnavailableError,
  );
});

test("rejects envelopes without a report array", async () => {
  await assert.rejects(
    getHarnessReports(
      async () => response({ schemaVersion: "2026-09-10", requestId: "request-123", data: {} }),
      "http://127.0.0.1:4317",
    ),
    client.ConnectorUnavailableError,
  );
});

test("reports a localized unavailable error when the Connector cannot be reached", async () => {
  await assert.rejects(
    getHarnessReports(
      async () => Promise.reject(new Error("network unavailable")),
      "http://127.0.0.1:4317",
    ),
    (error: unknown) => {
      return assertUnavailable(error);
    },
  );
});

test("rejects malformed Harness reports and capability facts from a successful envelope", async () => {
  const malformedReports = [
    null,
    { ...reports[0], facts: null },
    { ...reports[0], facts: [fact("installation", "ready", "Installed."), { ...fact("version", "ready", "Version."), status: "connected" }] },
    { ...reports[0], facts: [{ ...fact("execution", "unknown", "Not verified."), evidence: [42] }] },
  ];

  for (const malformedReport of malformedReports) {
    await assert.rejects(
      getHarnessReports(
        async () => response({ schemaVersion: "2026-09-10", requestId: "request-123", data: [malformedReport] }),
        "http://127.0.0.1:4317",
      ),
      assertUnavailable,
    );
  }
});

test("allows only the proxy or loopback origins for the Connector base URL", () => {
  const resolve = (client as Record<string, unknown>).resolveConnectorBaseUrl;
  assert.equal(typeof resolve, "function", "expected a loopback-only Connector base URL resolver");

  const resolveConnectorBaseUrl = resolve as (value: string | undefined) => string;
  assert.equal(resolveConnectorBaseUrl(undefined), "");
  assert.equal(resolveConnectorBaseUrl(""), "");
  assert.equal(resolveConnectorBaseUrl("http://127.0.0.1:4317/"), "http://127.0.0.1:4317");
  assert.equal(resolveConnectorBaseUrl("http://localhost:4317"), "http://localhost:4317");
  assert.throws(() => resolveConnectorBaseUrl("http://connector.example.test"), assertUnavailable);
  assert.throws(() => resolveConnectorBaseUrl("https://connector.example.test"), assertUnavailable);
});

test("does not send a request when a Connector base URL is outside loopback", async () => {
  let requested = false;

  await assert.rejects(
    getHarnessReports(async () => {
      requested = true;
      return response({});
    }, "http://connector.example.test"),
    assertUnavailable,
  );

  assert.equal(requested, false);
});

test("returns rule summaries and encodes optional filters", async () => {
  let request: { url: string; init: RequestInit | undefined } | undefined;
  const result = await getRules(async (input, init) => {
    request = { url: String(input), init };
    return response({ schemaVersion: "2026-09-10", requestId: "request-123", data: rules });
  }, "http://127.0.0.1:4317", { q: "review plan", format: "agents" });

  assert.deepEqual(result, rules);
  assert.deepEqual(request, {
    url: "http://127.0.0.1:4317/api/rules?q=review+plan&format=agents",
    init: { headers: { Accept: "application/json" } },
  });
});

test("returns a complete rule detail", async () => {
  const result = await getRule(async () => response({
    schemaVersion: "2026-09-10",
    requestId: "request-123",
    data: rule,
  }), "http://127.0.0.1:4317", rule.id);

  assert.deepEqual(result, rule);
});

test("rejects unknown rule enums, malformed envelopes, and unauthorized rules responses", async () => {
  const invalidResponses = [
    { schemaVersion: "2026-09-10", requestId: "request-123", data: [{ ...rules[0]!, format: "other" }] },
    { schemaVersion: "wrong", requestId: "request-123", data: rules },
    { schemaVersion: "2026-09-10", requestId: "request-123", data: [{ ...rule, content: 42 }] },
  ];

  for (const body of invalidResponses) {
    await assert.rejects(getRules(async () => response(body), "http://127.0.0.1:4317"), assertUnavailable);
  }
  await assert.rejects(
    getRules(async () => response({ code: "UNAUTHORIZED" }, false), "http://127.0.0.1:4317"),
    assertUnavailable,
  );
});

test("bootstraps the web API client, retains its Bearer session only in memory, and reads the authorized root", async () => {
  const create = (client as Record<string, unknown>).createConnectorSessionClient;
  assert.equal(typeof create, "function", "expected a session-aware Connector client factory");

  const root = await mkdtemp(path.join(tmpdir(), "skillstudio-web-bootstrap-"));
  await writeFile(path.join(root, "AGENTS.md"), "# Web bootstrap\n\nUse the session.", "utf8");
  const connector = createConnectorServer({ port: 0, bootstrapToken: "bootstrap-123" });
  const port = await connector.listen();
  try {
    const api = (create as (fetcher: typeof fetch, baseUrl: string) => {
      bootstrap(bootstrapToken: string, roots: string[]): Promise<unknown>;
      getRules(): Promise<RuleSummary[]>;
    })(fetch, `http://127.0.0.1:${port}`);

    await assert.rejects(api.getRules(), assertUnavailable);
    await api.bootstrap("bootstrap-123", [root]);
    const listed = await api.getRules();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.fileName, "AGENTS.md");
  } finally {
    await connector.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("renders evidence-backed Hermes and DeepSeek capability headlines", () => {
  const headline = (statusScreen as Record<string, unknown>).reportHeadline;
  assert.equal(typeof headline, "function", "expected the status headline helper to be exported");

  const reportHeadline = headline as (report: HarnessReport) => string;
  assert.equal(reportHeadline(reports[1]!), "Hermes Agent · 已发现，运行时受阻");
  assert.equal(reportHeadline({
    ...reports[2]!,
    facts: reports[2]!.facts.map((current) => current.key === "execution" ? { ...current, status: "unknown" as const } : current),
  }), "DeepSeek Harness · 待验证");
  assert.equal(reportHeadline(reports[2]!), "DeepSeek Harness · 已发现源码，仅静态诊断");
});

test("renders the display-only loading state before Connector results arrive", () => {
  const markup = renderToStaticMarkup(createElement(statusScreen.App));

  assert.match(markup, /正在读取本地发现证据/);
  assert.doesNotMatch(markup, /API.?key|开始执行|运行 Harness/i);
});
