/**
 * Login with Repliz, seen from this server: the OAuth client that sends a user
 * to the Repliz consent page and redeems what comes back.
 *
 * Repliz is an OAuth authorization server of its own — "Login with Repliz",
 * for developer apps — and this server is registered there as one of those
 * apps. When a user picks "Continue with Repliz" on the sign-in page, they
 * approve this server on repliz.com, and the access and refresh tokens Repliz
 * issues are sealed into the tokens this server gives its own client, just as
 * a key pair is. Nothing is stored here.
 *
 * Repliz rotates refresh tokens: each use returns a new one and retires the
 * old. A client that retries a refresh whose answer it lost would present a
 * retired token and be signed out, so the answer to each refresh is replayed
 * for a minute — Repliz's own reuse window — and concurrent refreshes of one
 * token share a single call.
 */

import { createHash } from "node:crypto";
import type { ReplizLoginSettings } from "./config.js";

export interface UpstreamTokens {
  accessToken: string;
  refreshToken: string;
  /** When the access token stops working, in ms since the epoch. */
  expiresAt: number;
}

/** Repliz refused the grant — expired, used, or the connection was removed. The user signs in again. */
export class LoginGrantError extends Error {}
/** Repliz could not be reached, or was overloaded. Worth retrying. */
export class LoginUnavailableError extends Error {}
/** Repliz refused this server's own registration: a setup problem for the operator, not the user. */
export class LoginSetupError extends Error {}

export interface ReplizLoginOptions extends ReplizLoginSettings {
  /** This server's callback, registered as a redirect URI of the app in Repliz. */
  redirectUri: string;
  /** Defaults to the global fetch; tests pass a stub. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Matches OAUTH_REFRESH_REUSE_WINDOW in the Repliz API. */
export const REFRESH_REPLAY_MS = 60_000;
/**
 * Bounds the replay memory: an entry is about 1.2 KB (mostly the Repliz access
 * token), so this is under 3 MB even when full. With connections refreshing
 * about once an hour, 2,000 refreshes inside one minute is well over 100,000
 * active users; past it, the oldest answers are forgotten early.
 */
const REFRESH_REPLAY_ENTRIES = 2_000;
const DEFAULT_TIMEOUT_MS = 15_000;
/** Used when Repliz leaves out expires_in; its access tokens live an hour. */
const DEFAULT_ACCESS_TOKEN_MS = 60 * 60_000;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export class ReplizLogin {
  private readonly replay = new Map<string, { tokens: UpstreamTokens; until: number }>();
  private readonly inFlight = new Map<string, Promise<UpstreamTokens>>();

  constructor(private readonly options: ReplizLoginOptions) {}

  /** The Repliz consent page for one sign-in. */
  authorizeUrl(state: string, codeChallenge: string): string {
    const url = new URL(this.options.authorizeUrl.href);
    const params: Record<string, string> = {
      client_id: this.options.clientId,
      redirect_uri: this.options.redirectUri,
      response_type: "code",
      scope: this.options.scopes.join(" "),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.href;
  }

  exchangeCode(code: string, codeVerifier: string): Promise<UpstreamTokens> {
    return this.token({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.options.redirectUri,
      code_verifier: codeVerifier,
    });
  }

  refresh(refreshToken: string, now = Date.now()): Promise<UpstreamTokens> {
    const key = digest(refreshToken);
    const replayed = this.replay.get(key);
    if (replayed && replayed.until > now) return Promise.resolve(replayed.tokens);

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const call = this.token({ grant_type: "refresh_token", refresh_token: refreshToken })
      .then((tokens) => {
        if (this.replay.size >= REFRESH_REPLAY_ENTRIES) this.sweep();
        if (this.replay.size >= REFRESH_REPLAY_ENTRIES) {
          const oldest = this.replay.keys().next().value;
          if (oldest !== undefined) this.replay.delete(oldest);
        }
        this.replay.set(key, { tokens, until: Date.now() + REFRESH_REPLAY_MS });
        return tokens;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, call);
    return call;
  }

  /** Forget refresh answers past their replay window. */
  sweep(now = Date.now()): void {
    for (const [key, entry] of this.replay) {
      if (entry.until <= now) this.replay.delete(key);
    }
  }

  private async token(fields: Record<string, string>): Promise<UpstreamTokens> {
    const { tokenUrl, clientId, clientSecret } = this.options;
    const body = new URLSearchParams({ ...fields, client_id: clientId });
    if (clientSecret) body.set("client_secret", clientSecret);

    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: body.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (err) {
      throw new LoginUnavailableError(`could not reach ${tokenUrl.host}: ${err instanceof Error ? err.message : err}`);
    }

    const text = await response.text().catch(() => "");
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) json = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: a proxy's error page, most likely. The status decides.
    }

    if (response.ok) {
      const { access_token, refresh_token, expires_in } = json;
      if (typeof access_token !== "string" || !access_token || typeof refresh_token !== "string" || !refresh_token) {
        throw new LoginUnavailableError(`${tokenUrl.host} answered ${response.status} without tokens`);
      }
      const lifetime = typeof expires_in === "number" && expires_in > 0 ? expires_in * 1000 : DEFAULT_ACCESS_TOKEN_MS;
      return { accessToken: access_token, refreshToken: refresh_token, expiresAt: Date.now() + lifetime };
    }

    const error = typeof json.error === "string" ? json.error : "";
    const description =
      typeof json.error_description === "string"
        ? json.error_description
        : typeof json.message === "string"
          ? json.message
          : text.slice(0, 200);
    const detail = `HTTP ${response.status}${error ? ` ${error}` : ""}${description ? `: ${description}` : ""}`;

    if (response.status === 429 || response.status >= 500) throw new LoginUnavailableError(detail);
    if (error === "invalid_grant") throw new LoginGrantError(detail);
    // invalid_client, unauthorized_client, unsupported_grant_type, invalid_request:
    // nothing the user can fix by signing in again.
    throw new LoginSetupError(detail);
  }
}
