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
  private readonly sessions = new Set<string>();
  private bootstrapUsed = false;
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

  canBootstrap(request: IncomingMessage): boolean {
    const token = bearerToken(request);
    return !this.bootstrapUsed
      && this.bootstrapToken !== undefined
      && token !== null
      && this.now() - this.issuedAt < 60_000
      && matches(token, this.bootstrapToken);
  }

  issueSession(request: IncomingMessage): string | null {
    if (!this.canBootstrap(request)) return null;
    this.bootstrapUsed = true;
    const token = randomUUID();
    this.sessions.add(token);
    return token;
  }
}
