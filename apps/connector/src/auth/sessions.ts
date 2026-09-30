import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { performance } from "node:perf_hooks";

function bearerToken(request: IncomingMessage): string | null {
  const value = request.headers.authorization;
  if (typeof value !== "string" || !value.startsWith("Bearer ")) return null;
  const token = value.slice("Bearer ".length);
  return token === "" ? null : token;
}

function matches(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

/** In-memory local sessions issued from a caller-provided bootstrap credential. */
export class RuleSessionStore {
  private readonly sessions = new Map<string, { id: string; rootIds: Set<string> }>();
  private bootstrapState: "ready" | "reserved" | "used" = "ready";
  private reservation: symbol | undefined;
  private readonly issuedAt: number;
  private readonly now: () => number;

  constructor(
    private readonly bootstrapToken: string | undefined,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.issuedAt = this.now();
  }

  isAuthorized(request: IncomingMessage): boolean {
    const token = bearerToken(request);
    return token !== null && this.sessions.has(token);
  }

  isAuthorizedForRoot(request: IncomingMessage, rootId: string): boolean {
    const token = bearerToken(request);
    return token !== null && (this.sessions.get(token)?.rootIds.has(rootId) ?? false);
  }

  /** Stable opaque identity for an active Bearer session; never return the token. */
  getSessionId(request: IncomingMessage): string | null {
    const token = bearerToken(request);
    return token === null ? null : this.sessions.get(token)?.id ?? null;
  }

  canBootstrap(request: IncomingMessage): boolean {
    const token = bearerToken(request);
    return this.bootstrapState === "ready"
      && this.bootstrapToken !== undefined
      && token !== null
      && this.now() - this.issuedAt < 60_000
      && matches(token, this.bootstrapToken);
  }

  reserveBootstrap(request: IncomingMessage): symbol | null {
    if (!this.canBootstrap(request)) return null;
    const reservation = Symbol("bootstrap");
    this.bootstrapState = "reserved";
    this.reservation = reservation;
    return reservation;
  }

  commitBootstrap(reservation: symbol, rootIds: string[] = []): string | null {
    if (this.bootstrapState !== "reserved" || this.reservation !== reservation) return null;
    if (this.now() - this.issuedAt >= 60_000) return null;
    this.bootstrapState = "used";
    this.reservation = undefined;
    const token = randomUUID();
    this.sessions.set(token, { id: randomUUID(), rootIds: new Set(rootIds) });
    return token;
  }

  abortBootstrap(reservation: symbol): void {
    if (this.bootstrapState !== "reserved" || this.reservation !== reservation) return;
    this.bootstrapState = "ready";
    this.reservation = undefined;
  }
}
