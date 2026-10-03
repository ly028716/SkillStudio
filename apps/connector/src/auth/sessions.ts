import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { performance } from "node:perf_hooks";
import type { PersistedSession } from "../state/store.js";

export const SESSION_COOKIE_NAME = "skillstudio_session";
export const SESSION_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

function sessionHash(token: string): string { return createHash("sha256").update(token).digest("hex"); }

function sessionCredential(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization;
  let bearer: string | null = null;
  if (authorization !== undefined) {
    if (typeof authorization !== "string" || !/^Bearer [A-Za-z0-9._~-]{1,256}$/.test(authorization)) return null;
    bearer = authorization.slice(7);
  }
  const cookieHeader = request.headers.cookie;
  let cookie: string | null = null;
  if (cookieHeader !== undefined) {
    if (typeof cookieHeader !== "string") return null;
    let matches = 0;
    for (const part of cookieHeader.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) { if (part.trim() === "") continue; return null; }
      const name = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      if (name !== SESSION_COOKIE_NAME) continue;
      matches += 1;
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(value)) return null;
      cookie = value;
    }
    if (matches > 1) return null;
  }
  if (bearer !== null && cookie !== null && bearer !== cookie) return null;
  return bearer ?? cookie;
}

function matches(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

/** Local sessions; only a one-way digest is written to durable state. */
export class RuleSessionStore {
  private readonly sessions = new Map<string, { id: string; rootIds: Set<string> }>();
  private bootstrapState: "ready" | "reserved" | "used" = "ready";
  private reservation: symbol | undefined;
  private readonly issuedAt: number;
  private readonly now: () => number;
  private persistSessions?: (sessions: PersistedSession[]) => Promise<void>;

  constructor(private readonly bootstrapToken: string | undefined, options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => performance.now());
    this.issuedAt = this.now();
  }

  setPersistence(callback: (sessions: PersistedSession[]) => Promise<void>): void { this.persistSessions = callback; }

  restore(sessions: PersistedSession[], validRootIds: Set<string>): void {
    this.sessions.clear();
    for (const session of sessions) {
      const rootIds = session.rootIds.filter((id) => validRootIds.has(id));
      if (rootIds.length) this.sessions.set(session.tokenHash, { id: session.id, rootIds: new Set(rootIds) });
    }
  }

  exportPersistedSessions(): PersistedSession[] {
    return [...this.sessions.entries()].map(([tokenHash, session]) => ({ id: session.id, tokenHash, rootIds: [...session.rootIds] }));
  }

  isAuthorized(request: IncomingMessage): boolean {
    const token = sessionCredential(request);
    return token !== null && this.sessions.has(sessionHash(token));
  }

  isAuthorizedForRoot(request: IncomingMessage, rootId: string): boolean {
    const token = sessionCredential(request);
    return token !== null && (this.sessions.get(sessionHash(token))?.rootIds.has(rootId) ?? false);
  }

  getSessionId(request: IncomingMessage): string | null {
    const token = sessionCredential(request);
    return token === null ? null : this.sessions.get(sessionHash(token))?.id ?? null;
  }

  canBootstrap(request: IncomingMessage): boolean {
    const token = request.headers.authorization?.startsWith("Bearer ") ? sessionCredential(request) : null;
    return this.bootstrapState === "ready" && this.bootstrapToken !== undefined && token !== null
      && this.now() - this.issuedAt < 60_000 && matches(token, this.bootstrapToken);
  }

  reserveBootstrap(request: IncomingMessage): symbol | null {
    if (!this.canBootstrap(request)) return null;
    const reservation = Symbol("bootstrap");
    this.bootstrapState = "reserved";
    this.reservation = reservation;
    return reservation;
  }

  async commitBootstrap(reservation: symbol, rootIds: string[] = [], reboundRootIds: string[] = []): Promise<string | null> {
    if (this.bootstrapState !== "reserved" || this.reservation !== reservation) return null;
    if (this.now() - this.issuedAt >= 60_000) return null;
    const rootIdSet = new Set(rootIds);
    let existingSession: { tokenHash: string; id: string; rootIds: Set<string> } | undefined;
    if (reboundRootIds.length > 0) {
      const rebound = new Set(reboundRootIds);
      if (rebound.size !== reboundRootIds.length || [...rebound].some((id) => !rootIdSet.has(id))) return null;
      const owners = [...this.sessions.entries()].filter(([, session]) => [...rebound].some((id) => session.rootIds.has(id)));
      if (owners.length !== 1) return null;
      const [tokenHash, session] = owners[0]!;
      // Rebind only a complete prior grant. This keeps the retained sync history
      // from disclosing root paths that the new session did not explicitly select.
      if ([...rebound].some((id) => !session.rootIds.has(id))
        || [...session.rootIds].some((id) => !rootIdSet.has(id))) return null;
      existingSession = { tokenHash, ...session };
    }
    this.bootstrapState = "used";
    this.reservation = undefined;
    const token = randomBytes(32).toString("base64url");
    const tokenHash = sessionHash(token);
    const previousSessions = new Map([...this.sessions].map(([key, value]) => [key, { id: value.id, rootIds: new Set(value.rootIds) }]));
    if (existingSession !== undefined) this.sessions.delete(existingSession.tokenHash);
    this.sessions.set(tokenHash, { id: existingSession?.id ?? randomUUID(), rootIds: rootIdSet });
    try { await this.persistSessions?.(this.exportPersistedSessions()); }
    catch (error) {
      this.sessions.clear();
      for (const [key, value] of previousSessions) this.sessions.set(key, value);
      this.bootstrapState = "ready";
      throw error;
    }
    return token;
  }

  abortBootstrap(reservation: symbol): void {
    if (this.bootstrapState !== "reserved" || this.reservation !== reservation) return;
    this.bootstrapState = "ready";
    this.reservation = undefined;
  }
}
