/**
 * Runtime configuration.
 *
 * This server is multi-tenant by design: it holds no credentials of its own.
 * Every user sends their own Repliz Access Key and Secret Key on each request,
 * and those are the only credentials the server ever uses. There is
 * deliberately no environment-variable fallback — one would silently lend the
 * operator's own workspace to any caller who omitted their keys.
 *
 * The Repliz Public API takes either of two credentials: an Access Key and
 * Secret Key as HTTP Basic Auth, or — for a user who signed in with "Continue
 * with Repliz" — an access token Repliz issued to this server, as a Bearer token.
 */

/** An Access Key and Secret Key from Settings > Public API, sent as HTTP Basic Auth. */
export interface ReplizKeys {
  accessKey: string;
  secretKey: string;
}

/** An access token from Login with Repliz, sent as a Bearer token. */
export interface ReplizToken {
  accessToken: string;
}

export type ReplizCredentials = ReplizKeys | ReplizToken;

export function isReplizKeys(creds: ReplizCredentials): creds is ReplizKeys {
  return "accessKey" in creds;
}

export type ReplizConfig = ReplizCredentials & {
  baseUrl: string;
};

const DEFAULT_BASE_URL = "https://api.repliz.com";

/** The Repliz API base URL, shared by every user on this host. */
export function getBaseUrl(): string {
  return (process.env.REPLIZ_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

type HeaderBag = Record<string, string | string[] | undefined>;

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Parse a user's Repliz credentials from request headers. Supports:
 *   - Authorization: Basic base64(accessKey:secretKey)   (mirrors Repliz's own auth)
 *   - X-Repliz-Access-Key + X-Repliz-Secret-Key          (explicit custom headers)
 * Returns null if no complete pair is present.
 */
export function credentialsFromHeaders(headers: HeaderBag): ReplizKeys | null {
  const auth = headerValue(headers["authorization"]);
  if (auth && /^basic\s+/i.test(auth)) {
    const decoded = Buffer.from(auth.replace(/^basic\s+/i, "").trim(), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx > 0) {
      const accessKey = decoded.slice(0, idx);
      const secretKey = decoded.slice(idx + 1);
      if (accessKey && secretKey) return { accessKey, secretKey };
    }
  }

  const accessKey = headerValue(headers["x-repliz-access-key"])?.trim();
  const secretKey = headerValue(headers["x-repliz-secret-key"])?.trim();
  if (accessKey && secretKey) return { accessKey, secretKey };

  return null;
}

/**
 * The OAuth access token from `Authorization: Bearer <token>`, or null when the
 * caller did not authenticate that way.
 */
export function bearerTokenFromHeaders(headers: HeaderBag): string | null {
  const auth = headerValue(headers["authorization"]);
  const match = auth?.match(/^bearer\s+(\S+)\s*$/i);
  return match ? match[1] : null;
}

// ─── Tunables ───────────────────────────────────────────────────────────────
// Defaults are sized for a ~1 GB VPS. The server keeps nothing between
// requests, so memory follows the number of requests in flight, not the number
// of connected users — maxConcurrentRequests() is what bounds it.

function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

/** Port to listen on. */
export function port(): number {
  return intFromEnv("PORT", 3000, 1);
}

/**
 * Hard cap on /mcp requests being handled at once, to bound memory. Each holds
 * a short-lived MCP server (~0.1 MB) until its response is sent. Default 500.
 */
export function maxConcurrentRequests(): number {
  return intFromEnv("REPLIZ_MAX_CONCURRENT_REQUESTS", 500, 1);
}

/**
 * /mcp requests allowed per user — per credential pair, not per address — per
 * minute, as a token bucket: this many at once, earned back evenly over the
 * minute (see RateLimiter). Default 0: no per-user limit, like the Repliz
 * Public API; the in-flight cap still bounds the load.
 */
export function rateLimitPerMinute(): number {
  return intFromEnv("REPLIZ_RATE_LIMIT_PER_MINUTE", 0, 0);
}

/**
 * Credential checks against the Repliz API allowed per IP per minute. Only keys
 * not already verified (or recently rejected) cost a check, so a user costs one
 * per REPLIZ_AUTH_CACHE_MINUTES; what this stops is one address cycling through
 * made-up keys. Default 300.
 */
export function verifyLimitPerMinute(): number {
  return intFromEnv("REPLIZ_VERIFY_LIMIT_PER_MINUTE", 300, 1);
}

/** Timeout for outbound calls to the Repliz API, in ms. Default 30s. */
export function requestTimeoutMs(): number {
  return intFromEnv("REPLIZ_REQUEST_TIMEOUT_SECONDS", 30, 1) * 1_000;
}

/** How long a successful credential check stays cached, in ms. Default 5 min. */
export function authCacheMs(): number {
  return intFromEnv("REPLIZ_AUTH_CACHE_MINUTES", 5, 1) * 60_000;
}

/**
 * Cap on a file copied through the server, in bytes. The body is buffered in
 * memory, so this directly bounds the spike one upload can cause. Default 100 MB.
 */
export function maxUploadBytes(): number {
  return intFromEnv("REPLIZ_MAX_UPLOAD_MB", 100, 1) * 1024 * 1024;
}

/**
 * Browser origins allowed to call the server. Empty means no CORS headers are
 * emitted, which is correct for server-side clients; "*" allows any origin.
 */
export function allowedOrigins(): string[] {
  const raw = process.env.REPLIZ_ALLOWED_ORIGINS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

/**
 * Express's `trust proxy` setting, which decides the address the per-IP rate
 * limiter counts against.
 *
 * Trusting every hop lets a caller forge `X-Forwarded-For` and get a fresh
 * bucket per request; trusting nothing behind a reverse proxy collapses every
 * user into one bucket. The default, "loopback", is right for the usual case
 * of Nginx or Caddy on the same host, since an outside caller cannot forge a
 * loopback source address. Override with REPLIZ_TRUST_PROXY ("false", "true",
 * a hop count, or an IP/subnet list) when the proxy sits elsewhere.
 */
export function trustProxySetting(): boolean | number | string {
  const raw = process.env.REPLIZ_TRUST_PROXY?.trim();
  if (!raw) return "loopback";
  if (raw.toLowerCase() === "true") return true;
  if (raw.toLowerCase() === "false") return false;
  const hops = Number(raw);
  if (Number.isInteger(hops) && hops >= 0) return hops;
  return raw; // comma-separated IPs / subnets, understood by Express
}

// ─── OAuth ──────────────────────────────────────────────────────────────────

export interface OAuthSettings {
  /** The public origin clients reach this server at, e.g. https://mcp.repliz.com. */
  publicUrl: URL;
  /** Seals every token this server issues. Changing it signs every user out. */
  secret: string;
  accessTokenMs: number;
  refreshTokenMs: number;
}

const MIN_OAUTH_SECRET_LENGTH = 32;
// Matches the MCP SDK, which accepts a plain-http issuer only for these hosts.
const LOCAL_ISSUER_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * OAuth settings, or null when OAuth is off because REPLIZ_OAUTH_SECRET is
 * unset. A half-finished setup throws, so a typo stops the server at startup
 * instead of surfacing at some user's first "Connect".
 */
export function oauthSettings(): OAuthSettings | null {
  const secret = process.env.REPLIZ_OAUTH_SECRET?.trim();
  if (!secret) return null;
  if (secret.length < MIN_OAUTH_SECRET_LENGTH) {
    throw new Error(
      `REPLIZ_OAUTH_SECRET must be at least ${MIN_OAUTH_SECRET_LENGTH} characters. ` +
        "Generate one with: openssl rand -base64 32"
    );
  }

  const rawUrl = process.env.REPLIZ_PUBLIC_URL?.trim();
  if (!rawUrl) {
    throw new Error(
      "REPLIZ_OAUTH_SECRET is set but REPLIZ_PUBLIC_URL is not. Set it to the public " +
        "origin clients reach this server at, e.g. https://mcp.repliz.com"
    );
  }
  let publicUrl: URL;
  try {
    publicUrl = new URL(rawUrl);
  } catch {
    throw new Error(`REPLIZ_PUBLIC_URL is not a valid URL: ${rawUrl}`);
  }
  // The OAuth endpoints are mounted at the root, so a path here would advertise
  // URLs that do not exist.
  if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
    throw new Error(`REPLIZ_PUBLIC_URL must be an origin with no path, e.g. https://mcp.repliz.com (got ${rawUrl})`);
  }
  if (publicUrl.protocol !== "https:" && !(publicUrl.protocol === "http:" && LOCAL_ISSUER_HOSTS.has(publicUrl.hostname))) {
    throw new Error(`REPLIZ_PUBLIC_URL must use https:// — plain http is accepted only for localhost (got ${rawUrl})`);
  }

  return {
    publicUrl,
    secret,
    accessTokenMs: intFromEnv("REPLIZ_OAUTH_ACCESS_TOKEN_MINUTES", 60, 1) * 60_000,
    refreshTokenMs: intFromEnv("REPLIZ_OAUTH_REFRESH_TOKEN_DAYS", 30, 1) * 86_400_000,
  };
}

// ─── Login with Repliz ─────────────────────────────────────────────────────

/**
 * The scopes the consent page asks for unless REPLIZ_LOGIN_SCOPES says
 * otherwise: enough for every tool here. Repliz lets a `:write` scope stand in
 * for its `:read` (and its consent page says so — "See, create, edit, and
 * delete…"), so the write scope of each section is asked for alone, plus
 * `research:read`, which has no write. That is half the lines on the consent
 * page, and half the scope list carried inside every access token, for the
 * same access. Repliz always adds `profile`.
 */
export const REPLIZ_LOGIN_SCOPES = [
  "profile",
  "account:write",
  "comment:write",
  "contact:write",
  "knowledge:write",
  "addon:write",
  "schedule:write",
  "chat:write",
  "broadcast:write",
  "content:write",
  "research:read",
  "report:write",
  "automation:write",
  "listener:write",
  "watcher:write",
  "template:write",
  "webhook:write",
  "storage:write",
];

export interface ReplizLoginSettings {
  /** The client id of this server's app, registered in Repliz under Settings > Developer. */
  clientId: string;
  /** Absent for an app registered as public, which relies on PKCE alone. */
  clientSecret?: string;
  /** The consent page on the Repliz website. */
  authorizeUrl: URL;
  /** Where codes and refresh tokens are redeemed, on the Repliz API. */
  tokenUrl: URL;
  scopes: string[];
}

const DEFAULT_LOGIN_AUTHORIZE_URL = "https://repliz.com/oauth/authorize";

/**
 * Settings for "Continue with Repliz", or null when it is off because
 * REPLIZ_LOGIN_CLIENT_ID is unset. It sits inside the OAuth flow, so it also
 * needs OAuth on; the server checks that at startup.
 */
export function replizLoginSettings(): ReplizLoginSettings | null {
  const clientId = process.env.REPLIZ_LOGIN_CLIENT_ID?.trim();
  if (!clientId) return null;

  const rawAuthorize = process.env.REPLIZ_LOGIN_AUTHORIZE_URL?.trim() || DEFAULT_LOGIN_AUTHORIZE_URL;
  let authorizeUrl: URL;
  try {
    authorizeUrl = new URL(rawAuthorize);
  } catch {
    throw new Error(`REPLIZ_LOGIN_AUTHORIZE_URL is not a valid URL: ${rawAuthorize}`);
  }
  if (
    authorizeUrl.protocol !== "https:" &&
    !(authorizeUrl.protocol === "http:" && LOCAL_ISSUER_HOSTS.has(authorizeUrl.hostname))
  ) {
    throw new Error(
      `REPLIZ_LOGIN_AUTHORIZE_URL must use https:// — plain http is accepted only for localhost (got ${rawAuthorize})`
    );
  }

  const rawScopes = process.env.REPLIZ_LOGIN_SCOPES?.trim();
  const scopes = rawScopes ? rawScopes.split(/[\s,]+/).filter(Boolean) : REPLIZ_LOGIN_SCOPES;

  return {
    clientId,
    clientSecret: process.env.REPLIZ_LOGIN_CLIENT_SECRET?.trim() || undefined,
    authorizeUrl,
    tokenUrl: new URL(`${getBaseUrl()}/public/oauth/token`),
    scopes,
  };
}
