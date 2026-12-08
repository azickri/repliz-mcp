/**
 * The bounds that keep an internet-facing, stateless endpoint cheap to run.
 *
 * Everything here is deliberately free of Express and of the MCP SDK so it can
 * be tested directly — these are the parts where a quiet mistake turns into a
 * security hole or an unbounded memory leak.
 */

import { createHash } from "node:crypto";
import {
  authCacheMs,
  isReplizKeys,
  maxConcurrentRequests,
  rateLimitPerMinute,
  type ReplizCredentials,
} from "./config.js";

/**
 * Stable, non-reversible fingerprint of a credential, used as the auth cache
 * key so the cache never holds a secret.
 *
 * The access key's length is prefixed so that no two different pairs can
 * produce the same input string — without it, ("ab", "c") and ("a", "bc")
 * would hash identically and one pair could ride the other's cached check.
 * A token's input starts with a letter and a pair's with a digit, so a token
 * can never share a fingerprint with a key pair either.
 */
export function fingerprint(creds: ReplizCredentials): string {
  const input = isReplizKeys(creds)
    ? `${creds.accessKey.length}:${creds.accessKey}:${creds.secretKey}`
    : `token:${creds.accessToken}`;
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Remembers credential pairs recently checked against Repliz, so each request
 * does not cost an extra API round-trip. The server keeps one for accepted
 * pairs, short enough that a revoked key stops working soon after, and one for
 * rejected pairs, shorter still, so a client retrying bad keys costs one check
 * a minute instead of one per request.
 */
export class AuthCache {
  private readonly entries = new Map<string, number>();

  /** `ttlMs` defaults to REPLIZ_AUTH_CACHE_MINUTES. */
  constructor(private readonly ttlMs: () => number = authCacheMs) {}

  has(hash: string, now = Date.now()): boolean {
    const expiry = this.entries.get(hash);
    if (expiry === undefined) return false;
    if (expiry <= now) {
      this.entries.delete(hash);
      return false;
    }
    return true;
  }

  add(hash: string, now = Date.now()): void {
    this.entries.set(hash, now + this.ttlMs());
  }

  sweep(now = Date.now()): void {
    for (const [hash, expiry] of this.entries) {
      if (expiry <= now) this.entries.delete(hash);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Per-key token bucket: `perMinute` requests a minute on average, and as many
 * at once from a key that has been quiet.
 *
 * Each key holds up to `perMinute` tokens and earns them back evenly, one every
 * 60 / `perMinute` seconds. A client past its budget is therefore refused only
 * until its next token, under a second at the default 120, where a fixed
 * one-minute window refused it for up to a minute: an agent that runs a burst
 * of reads and then the one write they were for got the write refused, and
 * models do not wait a minute before trying again. A script calling
 * nonstop is still held to `perMinute` a minute.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  /** `perMinute` defaults to the server-wide REPLIZ_RATE_LIMIT_PER_MINUTE. */
  constructor(private readonly perMinute: () => number = rateLimitPerMinute) {}

  /** Tokens `key` holds at `now`. A key never seen, or long quiet, holds a full bucket. */
  private tokens(key: string, limit: number, now: number): number {
    const bucket = this.buckets.get(key);
    if (!bucket) return limit;
    const earned = (Math.max(0, now - bucket.at) * limit) / 60_000;
    return Math.min(limit, bucket.tokens + earned);
  }

  /** Returns true if the request is allowed, and spends a token for it. */
  take(key: string, now = Date.now()): boolean {
    const limit = this.perMinute();
    const tokens = this.tokens(key, limit, now);
    if (tokens < 1) {
      this.buckets.set(key, { tokens, at: now });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    return true;
  }

  /** Whole seconds until `key` may make a request again; 0 when it may now. */
  retryAfterSeconds(key: string, now = Date.now()): number {
    const limit = this.perMinute();
    const missing = 1 - this.tokens(key, limit, now);
    if (missing <= 0) return 0;
    return Math.max(1, Math.ceil((missing * 60) / limit));
  }

  /** Forget keys whose bucket has filled up again: they are no different from a key never seen. */
  sweep(now = Date.now()): void {
    const limit = this.perMinute();
    for (const key of this.buckets.keys()) {
      if (this.tokens(key, limit, now) >= limit) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * Counts the requests a rate limiter refused per key, so the log names who is
 * over their budget without a line per refused request: a script calling
 * nonstop is refused hundreds of times a minute.
 *
 * The first refusal is reported at once, then at most one report a minute per
 * key with how many were refused since the last; `sweep` hands back what is
 * still unreported once that minute has passed.
 */
export class RefusalLog {
  private readonly entries = new Map<string, { label: string; refused: number; nextAt: number }>();

  constructor(private readonly intervalMs = 60_000) {}

  /**
   * Count a refusal for `key`, described by `label` in the report. Returns the
   * number of refusals to report now, or 0 when the report waits.
   */
  count(key: string, label: string, now = Date.now()): number {
    const entry = this.entries.get(key);
    if (!entry || entry.nextAt <= now) {
      const refused = (entry?.refused ?? 0) + 1;
      this.entries.set(key, { label, refused: 0, nextAt: now + this.intervalMs });
      return refused;
    }
    entry.label = label;
    entry.refused += 1;
    return 0;
  }

  /** Drop keys whose minute has passed, returning the refusals they still had to report. */
  sweep(now = Date.now()): Array<{ label: string; refused: number }> {
    const due: Array<{ label: string; refused: number }> = [];
    for (const [key, entry] of this.entries) {
      if (entry.nextAt > now) continue;
      if (entry.refused > 0) due.push({ label: entry.label, refused: entry.refused });
      this.entries.delete(key);
    }
    return due;
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Counts requests being handled right now and refuses past a cap.
 *
 * The server keeps no sessions, so this is the one number memory follows: each
 * admitted request holds a short-lived MCP server until its response is sent.
 */
export class InFlightLimiter {
  private count = 0;

  /** `max` defaults to the server-wide REPLIZ_MAX_CONCURRENT_REQUESTS. */
  constructor(private readonly max: () => number = maxConcurrentRequests) {}

  /**
   * Claim a slot. Returns the function that gives it back, or null when every
   * slot is taken. Releasing twice is harmless, so callers can wire the release
   * to every way a request can end without counting how many fired.
   */
  acquire(): (() => void) | null {
    if (this.count >= this.max()) return null;
    this.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count -= 1;
    };
  }

  get size(): number {
    return this.count;
  }
}
