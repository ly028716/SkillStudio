import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { CapabilityFact, CreateSyncPreviewRequest, HarnessReport, RuleDetail, RuleSummary, SyncPreview, SyncRecord } from "@skillstudio/contracts";
import * as client from "../apps/web/src/api/client.js";
import * as statusScreen from "../apps/web/src/App.js";
import * as adaptersPage from "../apps/web/src/features/adapters/AdaptersPage.js";
import { createConnectorServer } from "../apps/connector/src/http/server.js";

const checkedAt = "2026-09-10T12:00:00.000Z";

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

test("test_root_suggestions_send_bootstrap_token_and_validate_response", async () => {
  const suggestion = { schemaVersion: "2026-09-10", id: "claude-config", host: "claude-code", path: "/home/.claude", purpose: "Claude rules", available: true };
  let payload: unknown = [suggestion];
  let schemaVersion = "2026-09-10";
  const api = client.createConnectorSessionClient(async (url, init) => {
    assert.equal(url, "http://127.0.0.1:3000/api/root-suggestions");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer bootstrap-token");
    assert.equal(init?.body, undefined);
    return Response.json({ schemaVersion, requestId: "suggestions", data: payload });
  }, "http://127.0.0.1:3000");
  assert.deepEqual(await api.getRootSuggestions("bootstrap-token"), [suggestion]);
  assert.deepEqual(api.getRoots(), []);
  for (const invalid of [{ schemaVersion: "wrong" }, { id: "unknown" }, { host: "unknown" }, { host: "codex" }, { path: 42 }, { purpose: null }, { available: "yes" }]) {
    payload = [{ ...suggestion, ...invalid }];
    await assert.rejects(api.getRootSuggestions("bootstrap-token"), client.ConnectorUnavailableError);
  }
  payload = [suggestion, suggestion];
  await assert.rejects(api.getRootSuggestions("bootstrap-token"), client.ConnectorUnavailableError);
  payload = [suggestion];
  schemaVersion = "wrong";
  await assert.rejects(api.getRootSuggestions("bootstrap-token"), client.ConnectorUnavailableError);
});

test("test_bootstrap_sends_selected_suggestion_ids", async () => {
  const api = client.createConnectorSessionClient(async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { roots: ["/project"], suggestionIds: ["claude-config", "agent-skills"] });
    return Response.json({ schemaVersion: "2026-09-10", requestId: "bootstrap", data: { roots: [] } });
  }, "");
  await api.bootstrap("token", ["/project"], ["claude-config", "agent-skills"]);
});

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
const syncRequest: CreateSyncPreviewRequest = { sourceRuleId: rule.id, sourceVersion: rule.contentVersion, targetRootId: "root-123", targetDirectory: "target", targetFormat: "skill", skillMetadata: { name: "review", description: "Review changes" } };
const syncPreview: SyncPreview = { schemaVersion: "2026-09-10", previewId: "preview-123", expiresAt: "2026-09-10T12:05:00.000Z", source: { id: rule.id, rootId: rule.rootId, path: rule.relativePath, format: rule.format, version: rule.contentVersion, title: rule.title }, target: { rootId: "root-123", directory: "target", relativePath: "target/SKILL.md", absolutePath: "C:\\rules\\target\\SKILL.md", format: "skill", state: "missing", contentVersion: null, currentContent: null }, content: "---\nname: review\ndescription: Review changes\n---\n", warnings: [], canConfirm: true };
const syncRecord: SyncRecord = { id: "record-123", time: checkedAt, source: syncPreview.source, target: { rootId: "root-123", relativePath: "target/SKILL.md", format: "skill" }, status: "created" };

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
    init: { credentials: "include", headers: { Accept: "application/json" } },
  });

  let sameOriginRequest: { url: string; init: RequestInit | undefined } | undefined;
  await getRules(async (input, init) => {
    sameOriginRequest = { url: String(input), init };
    return response({ schemaVersion: "2026-09-10", requestId: "request-123", data: rules });
  }, "");
  assert.deepEqual(sameOriginRequest, {
    url: "/api/rules",
    init: { credentials: "same-origin", headers: { Accept: "application/json" } },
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

test("accepts custom Claude filenames in summaries and details and rejects empty filenames", async () => {
  const custom = { ...rules[0]!, format: "claude", relativePath: ".claude/rules/security.MD", fileName: "security.MD" };
  const customDetail = { ...custom, content: "# Security guidance\n" };
  const envelope = (data: unknown) => ({ schemaVersion: "2026-09-10", requestId: "request-123", data });
  assert.deepEqual(await getRules(async () => response(envelope([custom])), "http://127.0.0.1:4317"), [custom]);
  assert.deepEqual(await getRule(async () => response(envelope(customDetail)), "http://127.0.0.1:4317", custom.id), customDetail);
  for (const fileName of ["", null, 42]) {
    await assert.rejects(getRules(async () => response(envelope([{ ...custom, fileName }])), "http://127.0.0.1:4317"), assertUnavailable);
    await assert.rejects(getRule(async () => response(envelope({ ...customDetail, fileName })), "http://127.0.0.1:4317", custom.id), assertUnavailable);
  }
});

test("accepts discovered native tool rules and validates their source format in sync responses", async () => {
  const native = { ...rules[0]!, format: "tool-rule" as const, relativePath: ".trae/rules/security.md", fileName: "security.md" };
  const detail = { ...native, content: "# Native host rules\n" };
  const envelope = (data: unknown) => ({ schemaVersion: "2026-09-10", requestId: "request-123", data });
  assert.deepEqual(await getRules(async () => response(envelope([native])), "http://127.0.0.1:4317"), [native]);
  assert.deepEqual(await getRule(async () => response(envelope(detail)), "http://127.0.0.1:4317", native.id), detail);
  const nativeSourcePreview = { ...syncPreview, source: { ...syncPreview.source, format: "tool-rule" } };
  const api = client.createConnectorSessionClient(async () => response(envelope(nativeSourcePreview)), "");
  await assert.doesNotReject(api.createSyncPreview(syncRequest));
  const nativeTargetPreview = { ...syncPreview, target: { ...syncPreview.target, format: "tool-rule" } };
  const invalidTargetApi = client.createConnectorSessionClient(async () => response(envelope(nativeTargetPreview)), "");
  await assert.rejects(invalidTargetApi.createSyncPreview(syncRequest), client.ConnectorUnavailableError);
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

test("bootstraps without retaining a session token and reads the authorized root using its cookie", async () => {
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
    })(cookieAwareFetch(fetch), `http://127.0.0.1:${port}`);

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

test("renders the session restore loading state before Connector results arrive", () => {
  const markup = renderToStaticMarkup(createElement(statusScreen.App));

  assert.match(markup, /正在恢复已配对会话/);
  assert.doesNotMatch(markup, /API.?key|开始执行|运行 Harness/i);
});

test("labels native host rule formats in the adapter summary", () => {
  assert.equal(adaptersPage.adapterFormatLabel("tool-rule"), "宿主原生规则 Markdown");
});

test("sync client sends paired requests with same-origin credentials and confirms with previewId only", async () => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const responses = [{ roots: [{ schemaVersion: "2026-09-10", id: "root-123", path: "C:\\rules" }] }, syncPreview, syncRecord, [syncRecord]];
  const api = client.createConnectorSessionClient(async (input, init) => {
    requests.push({ url: String(input), init });
    return response({ schemaVersion: "2026-09-10", requestId: "request-123", data: responses.shift() });
  }, "http://127.0.0.1:4317");
  await api.bootstrap("bootstrap-token", ["C:\\rules"]);
  assert.equal(requests[0]?.init?.credentials, "include");
  assert.equal(new Headers(requests[0]?.init?.headers).get("Authorization"), "Bearer bootstrap-token");
  assert.deepEqual(await api.createSyncPreview(syncRequest), syncPreview);
  assert.deepEqual(await api.confirmSync(syncPreview.previewId), syncRecord);
  assert.deepEqual(await api.getSyncRecords(), [syncRecord]);
  assert.equal(requests[1]?.url, "http://127.0.0.1:4317/api/sync/previews");
  assert.equal(requests[2]?.url, "http://127.0.0.1:4317/api/sync/previews/preview-123/confirm");
  assert.equal(requests[3]?.url, "http://127.0.0.1:4317/api/sync/records");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), syncRequest);
  assert.deepEqual(JSON.parse(String(requests[2]?.init?.body)), { previewId: "preview-123" });
  for (const request of requests.slice(1)) {
    assert.equal(request.init?.credentials, "include");
    assert.equal(new Headers(request.init?.headers).has("Authorization"), false);
  }
});

test("restores the active session roots from the cookie without a browser-held token", async () => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const roots = [{ schemaVersion: "2026-09-10", id: "root-123", path: "C:\\rules" }];
  const api = client.createConnectorSessionClient(async (input, init) => {
    requests.push({ url: String(input), init });
    return response({ schemaVersion: "2026-09-10", requestId: "session", data: { roots } });
  }, "http://127.0.0.1:4317");
  assert.deepEqual(await api.restoreSession(), roots);
  assert.deepEqual(api.getRoots(), roots);
  assert.equal(requests[0]?.url, "http://127.0.0.1:4317/api/session");
  assert.equal(requests[0]?.init?.credentials, "include");
  assert.equal(new Headers(requests[0]?.init?.headers).has("Authorization"), false);
});

test("restoreSession rejects an unauthorized or malformed session response", async () => {
  const unauthorized = client.createConnectorSessionClient(async () => ({ ...response({ code: "UNAUTHORIZED", message: "No session" }, false), status: 401 }), "");
  await assert.rejects(unauthorized.restoreSession(), (error: unknown) => error instanceof client.SessionRestoreError && error.reason === "unauthorized");
  assert.deepEqual(unauthorized.getRoots(), []);
  const malformed = client.createConnectorSessionClient(async () => response({ schemaVersion: "2026-09-10", requestId: "session", data: { roots: [{ id: 42 }] } }), "");
  await assert.rejects(malformed.restoreSession(), (error: unknown) => error instanceof client.SessionRestoreError && error.reason === "unavailable");
  assert.deepEqual(malformed.getRoots(), []);
  const offline = client.createConnectorSessionClient(async () => { throw new TypeError("offline"); }, "");
  await assert.rejects(offline.restoreSession(), (error: unknown) => error instanceof client.SessionRestoreError && error.reason === "unavailable");
});

test("a late session restore cannot overwrite roots from a newer bootstrap", async () => {
  let resolveRestore!: (response: Response) => void;
  const delayedRestore = new Promise<Response>((resolve) => { resolveRestore = resolve; });
  const newerRoots = [{ schemaVersion: "2026-09-10", id: "new-root", path: "C:\\new-rules", availability: "available" as const }];
  const olderRoots = [{ schemaVersion: "2026-09-10", id: "old-root", path: "C:\\old-rules", availability: "available" as const }];
  const api = client.createConnectorSessionClient(async (input) => String(input).endsWith("/api/session")
    ? delayedRestore
    : Response.json({ schemaVersion: "2026-09-10", requestId: "bootstrap", data: { roots: newerRoots } }), "");

  const olderRequest = api.restoreSession();
  await api.bootstrap("bootstrap-token", ["C:\\new-rules"]);
  resolveRestore(Response.json({ schemaVersion: "2026-09-10", requestId: "old-session", data: { roots: olderRoots } }));

  assert.deepEqual(await olderRequest, newerRoots);
  assert.deepEqual(api.getRoots(), newerRoots);
});

test("sync client rejects malformed responses and preserves distinct service errors", async () => {
  for (const badData of [{ ...syncPreview, canConfirm: "yes" }, { ...syncPreview, expiresAt: "invalid" }, { ...syncPreview, warnings: [{ kind: "other", message: "bad" }] }]) {
    const api = client.createConnectorSessionClient(async () => response({ schemaVersion: "2026-09-10", requestId: "request-123", data: badData }), "");
    await assert.rejects(api.createSyncPreview(syncRequest), client.ConnectorUnavailableError);
  }
  for (const code of ["CONFLICT", "PREVIEW_EXPIRED", "UNAUTHORIZED"] ) {
    const api = client.createConnectorSessionClient(async () => ({ ...response({ code, message: code }, false), status: code === "PREVIEW_EXPIRED" ? 410 : 409 }), "");
    await assert.rejects(api.confirmSync("preview-123"), (error: unknown) => error instanceof client.SyncRequestError && error.code === code);
  }
});
