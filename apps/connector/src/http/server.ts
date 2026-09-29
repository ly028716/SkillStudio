import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { createEnvelope, type CreateRuleRequest, type HarnessReport, type RuleFormat, type UpdateRuleRequest } from "@skillstudio/contracts";

import {
  createHarnessesService,
  type HarnessesService,
} from "../harnesses/service.js";
import { RuleSessionStore } from "../auth/sessions.js";
import { listToolAdapters } from "../adapters/registry.js";
import { RuleRepository, RuleRepositoryError } from "../rules/repository.js";

const LOOPBACK_ADDRESS = "127.0.0.1";
const JSON_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
} as const;

interface ConnectorServerOptions {
  port: number;
  requestId?: () => string;
  discoverHarnesses?: () => Promise<HarnessReport[]>;
  harnesses?: HarnessesService;
  rules?: RuleRepository;
  isRuleSessionAuthorized?: (request: IncomingMessage) => boolean;
  isRuleRootAuthorized?: (request: IncomingMessage, rootId: string) => boolean;
  sessions?: RuleSessionStore;
  bootstrapToken?: string;
}

export interface ConnectorServer {
  listen(): Promise<number>;
  close(): Promise<void>;
  address(): AddressInfo;
}

function writeJson(response: import("node:http").ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, JSON_HEADERS);
  response.end(JSON.stringify(body));
}

function notFound(requestId: string): { code: "NOT_FOUND"; message: string; requestId: string } {
  return {
    code: "NOT_FOUND",
    message: "The requested endpoint was not found.",
    requestId,
  };
}

function invalidRuleQuery(requestId: string): { code: "INVALID_REQUEST"; message: string; requestId: string } {
  return { code: "INVALID_REQUEST", message: "The rule query is invalid.", requestId };
}

function unauthorized(requestId: string): { code: "UNAUTHORIZED"; message: string; requestId: string } {
  return { code: "UNAUTHORIZED", message: "A paired session is required.", requestId };
}

function parseRuleQuery(searchParams: URLSearchParams): { query?: string; format?: RuleFormat } | null {
  const supported = new Set(["q", "format"]);
  const seen = new Set<string>();
  for (const [key] of searchParams) {
    if (!supported.has(key) || seen.has(key)) return null;
    seen.add(key);
  }
  const query = searchParams.get("q");
  const format = searchParams.get("format");
  if (query !== null && query.length > 200) return null;
  if (format !== null && format !== "skill" && format !== "claude" && format !== "agents") return null;
  return {
    ...(query === null ? {} : { query }),
    ...(format === null ? {} : { format }),
  };
}

function isBootstrapRequest(value: unknown): value is { roots: string[] } {
  return typeof value === "object"
    && value !== null
    && "roots" in value
    && Array.isArray((value as { roots?: unknown }).roots)
    && (value as { roots: unknown[] }).roots.every((root) => typeof root === "string");
}

async function readJsonBody(request: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error("body too large");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCreateRuleRequest(value: unknown): CreateRuleRequest | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !["rootId", "relativeDirectory", "format", "content"].includes(key))) return null;
  if (typeof value.rootId !== "string" || typeof value.relativeDirectory !== "string" || typeof value.content !== "string") return null;
  if (value.format !== "skill" && value.format !== "claude" && value.format !== "agents") return null;
  return { rootId: value.rootId, relativeDirectory: value.relativeDirectory, format: value.format, content: value.content };
}

function parseUpdateRuleRequest(value: unknown): UpdateRuleRequest | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !["content", "baseVersion"].includes(key))) return null;
  if (typeof value.content !== "string" || typeof value.baseVersion !== "string") return null;
  return { content: value.content, baseVersion: value.baseVersion };
}

function writeRuleError(response: import("node:http").ServerResponse, requestId: string, error: unknown): void {
  if (!(error instanceof RuleRepositoryError)) {
    writeJson(response, 500, { code: "INTERNAL", message: "The connector could not write the rule.", requestId });
    return;
  }
  const status = error.code === "NOT_FOUND" ? 404
    : error.code === "CONFLICT" || error.code === "ALREADY_EXISTS" ? 409
      : error.code === "LIMIT_EXCEEDED" ? 413
        : error.code === "PATH_OUTSIDE_ROOT" ? 403
          : 400;
  writeJson(response, status, {
    code: error.code,
    message: error.message,
    requestId,
    ...(error.current === undefined ? {} : { current: error.current }),
  });
}

async function rollbackRoots(rules: RuleRepository, rootIds: string[]): Promise<void> {
  await Promise.allSettled(rootIds.map((id) => rules.removeRoot(id)));
}

async function addBootstrapRoots(rules: RuleRepository, paths: string[]): Promise<{ scans: Awaited<ReturnType<RuleRepository["addRoot"]>>[]; rootIds: string[] }> {
  const addedRootIds: string[] = [];
  try {
    const scans = [];
    for (const path of paths) {
      const scan = await rules.addRoot(path);
      addedRootIds.push(scan.root.id);
      scans.push(scan);
    }
    return { scans, rootIds: addedRootIds };
  } catch (error) {
    await rollbackRoots(rules, addedRootIds);
    throw error;
  }
}

export function createConnectorServer(options: ConnectorServerOptions): ConnectorServer {
  const requestId = options.requestId ?? randomUUID;
  const harnesses = options.harnesses ?? createHarnessesService({
    discoverHarnesses: options.discoverHarnesses ?? (async () => []),
  });
  const rules = options.rules ?? new RuleRepository();
  const sessions = options.sessions ?? new RuleSessionStore(options.bootstrapToken);
  const isRuleSessionAuthorized = options.isRuleSessionAuthorized ?? ((request) => sessions.isAuthorized(request));
  const isRuleRootAuthorized = options.isRuleRootAuthorized ?? ((request, rootId) => sessions.isAuthorizedForRoot(request, rootId));
  const server = createServer(async (request, response) => {
    const id = requestId();
    const url = new URL(request.url ?? "/", `http://${LOOPBACK_ADDRESS}`);
    const { pathname } = url;

    if (pathname === "/api/bootstrap" && request.method === "POST") {
      const reservation = sessions.reserveBootstrap(request);
      if (reservation === null) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      try {
        const body = await readJsonBody(request);
        if (!isBootstrapRequest(body)) {
          writeJson(response, 400, invalidRuleQuery(id));
          sessions.abortBootstrap(reservation);
          return;
        }
        const registration = await addBootstrapRoots(rules, body.roots);
        const sessionToken = sessions.commitBootstrap(reservation, registration.rootIds);
        if (sessionToken === null) {
          await rollbackRoots(rules, registration.rootIds);
          sessions.abortBootstrap(reservation);
          writeJson(response, 401, unauthorized(id));
          return;
        }
        writeJson(response, 201, createEnvelope(id, { sessionToken, roots: registration.scans.map((scan) => scan.root) }));
      } catch {
        sessions.abortBootstrap(reservation);
        writeJson(response, 400, invalidRuleQuery(id));
      }
      return;
    }

    if (pathname === "/api/rules" && request.method === "POST") {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      let body: unknown;
      try { body = await readJsonBody(request, 7 * 1024 * 1024); } catch (error) {
        if (error instanceof Error && error.message === "body too large") {
          writeJson(response, 413, { code: "LIMIT_EXCEEDED", message: "规则请求超过大小限制。", requestId: id });
        } else writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      const createRequest = parseCreateRuleRequest(body);
      if (createRequest === null) {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      if (!isRuleRootAuthorized(request, createRequest.rootId)) {
        writeJson(response, 403, { code: "PATH_OUTSIDE_ROOT", message: "该会话未授权此规则根目录。", requestId: id });
        return;
      }
      try {
        writeJson(response, 201, createEnvelope(id, await rules.createRule(createRequest)));
      } catch (error) { writeRuleError(response, id, error); }
      return;
    }

    const updateRuleId = pathname.match(/^\/api\/rules\/([^/]+)\/content$/)?.[1];
    if (updateRuleId !== undefined && request.method === "PUT") {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      let decodedRuleId: string;
      try { decodedRuleId = decodeURIComponent(updateRuleId); } catch {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      const summary = rules.listRules().find((rule) => rule.id === decodedRuleId);
      if (summary === undefined) {
        writeJson(response, 404, notFound(id));
        return;
      }
      if (!isRuleRootAuthorized(request, summary.rootId)) {
        writeJson(response, 403, { code: "PATH_OUTSIDE_ROOT", message: "该会话未授权此规则根目录。", requestId: id });
        return;
      }
      let body: unknown;
      try { body = await readJsonBody(request, 7 * 1024 * 1024); } catch (error) {
        if (error instanceof Error && error.message === "body too large") {
          writeJson(response, 413, { code: "LIMIT_EXCEEDED", message: "规则请求超过大小限制。", requestId: id });
        } else writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      const updateRequest = parseUpdateRuleRequest(body);
      if (updateRequest === null) {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      try {
        writeJson(response, 200, createEnvelope(id, await rules.updateRule(decodedRuleId, updateRequest)));
      } catch (error) { writeRuleError(response, id, error); }
      return;
    }

    if (request.method !== "GET") {
      writeJson(response, 404, notFound(id));
      return;
    }

    if (pathname === "/api/health") {
      writeJson(response, 200, createEnvelope(id, { status: "ok" }));
      return;
    }

    if (pathname === "/api/harnesses") {
      try {
        writeJson(response, 200, createEnvelope(id, await harnesses.list()));
      } catch {
        writeJson(response, 500, {
          code: "INTERNAL",
          message: "The connector could not load harness status.",
          requestId: id,
        });
      }
      return;
    }

    if (pathname === "/api/adapters") {
      writeJson(response, 200, createEnvelope(id, listToolAdapters()));
      return;
    }

    if (pathname === "/api/rules") {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      const query = parseRuleQuery(url.searchParams);
      if (query === null) {
        writeJson(response, 400, invalidRuleQuery(id));
        return;
      }
      writeJson(response, 200, createEnvelope(id, rules.listRules(query)));
      return;
    }

    const ruleId = pathname.match(/^\/api\/rules\/([^/]+)$/)?.[1];
    if (ruleId !== undefined) {
      if (!isRuleSessionAuthorized(request)) {
        writeJson(response, 401, unauthorized(id));
        return;
      }
      try {
        let decodedRuleId: string;
        try {
          decodedRuleId = decodeURIComponent(ruleId);
        } catch {
          writeJson(response, 400, invalidRuleQuery(id));
          return;
        }
        writeJson(response, 200, createEnvelope(id, await rules.getRule(decodedRuleId)));
      } catch (error) {
        if (error instanceof RuleRepositoryError && error.code === "NOT_FOUND") {
          writeJson(response, 404, notFound(id));
          return;
        }
        writeJson(response, 500, {
          code: "INTERNAL",
          message: "The connector could not load the rule.",
          requestId: id,
        });
      }
      return;
    }

    writeJson(response, 404, notFound(id));
  });

  return {
    listen: () => listen(server, options.port),
    close: () => close(server),
    address: () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Connector server is not listening.");
      }
      return address;
    },
  };
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      server.off("listening", ready);
      reject(error);
    };
    const ready = (): void => {
      server.off("error", fail);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Connector server did not expose a TCP address."));
        return;
      }
      resolve(address.port);
    };

    server.once("error", fail);
    server.once("listening", ready);
    server.listen({ host: LOOPBACK_ADDRESS, port });
  });
}

function close(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}
