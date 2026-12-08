/**
 * OAuth 2.1 for clients that connect with a "Connect" button (Claude.ai,
 * ChatGPT) instead of custom headers.
 *
 * This server is the authorization server its clients talk to. Its sign-in
 * page offers two ways in, and seals whichever the user picks into the tokens
 * it issues:
 *
 *   - "Continue with Repliz": the user approves this server on repliz.com
 *     (Login with Repliz), and the access and refresh tokens Repliz issues
 *     for it are sealed in. See repliz-login.ts.
 *   - An Access Key and Secret Key, typed into the page and checked against
 *     Repliz; the keys themselves are sealed in.
 *
 * Every authorization code and token, and the client id of every client that
 * registers itself, is AES-256-GCM ciphertext under REPLIZ_OAUTH_SECRET, which
 * keeps the server storage-free: a token carries everything needed to serve
 * it, survives a restart, and is unreadable to anyone but this server. Clients
 * that identify themselves with a metadata document URL instead (CIMD) are
 * looked up from that URL.
 *
 * The price of holding no state is that this server cannot revoke a single
 * token early. That is bounded three ways: access tokens are short-lived;
 * every tool call still presents the sealed credential to Repliz, so rotating
 * a key, or removing the connection in Repliz, stops it working at once; and a
 * refresh goes back to Repliz, so the client is sent back to sign in. Changing
 * REPLIZ_OAUTH_SECRET signs every user out.
 *
 * The MCP SDK's mcpAuthRouter does the protocol work — discovery metadata,
 * request validation, PKCE — and calls into the provider defined here.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { ReplizCredentials, ReplizKeys } from "./config.js";
import { fingerprint } from "./guards.js";
import { assertPublicUrl } from "./net.js";
import { renderMessagePage, renderSignInPage, sendPage, type SignInPageInput } from "./oauth-page.js";
import { LoginGrantError, LoginSetupError, LoginUnavailableError, type ReplizLogin } from "./repliz-login.js";

// ─── Sealing ────────────────────────────────────────────────────────────────

/**
 * What a sealed value is for. Bound into the ciphertext, so one kind can never
 * be replayed as another. "upstream" is the state that rides to Repliz and back.
 */
export type SealKind = "client" | "signin" | "upstream" | "code" | "access" | "refresh";

const SEAL_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Far above any token this server mints; refuses absurd input before decoding it. */
const MAX_SEALED_CHARS = 16_384;
const HKDF_SALT = "repliz-mcp/oauth/v1";

/**
 * Authenticated encryption of small JSON payloads into URL-safe strings.
 *
 * Format: base64url(version · iv · tag · ciphertext), with the kind as
 * additional authenticated data. Any tampering, a wrong kind, or a different
 * secret fails authentication and opens to null.
 */
export class Sealer {
  private readonly encryptionKey: Buffer;
  private readonly macKey: Buffer;

  constructor(secret: string) {
    // Separate keys per purpose, so a value computed with one can never pass as the other.
    const derive = (info: string) => Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, info, 32));
    this.encryptionKey = derive("seal");
    this.macKey = derive("client-secret");
  }

  /** Seal a payload. With `ttlMs`, it stops opening once that much time has passed. */
  seal(kind: SealKind, payload: object, ttlMs?: number, now = Date.now()): string {
    const body = ttlMs === undefined ? payload : { ...payload, exp: now + ttlMs };
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv);
    cipher.setAAD(Buffer.from(kind));
    const data = Buffer.concat([cipher.update(JSON.stringify(body), "utf8"), cipher.final()]);
    return Buffer.concat([Buffer.from([SEAL_VERSION]), iv, cipher.getAuthTag(), data]).toString("base64url");
  }

  /** Open a sealed value, or null if it is forged, of another kind, or expired. */
  open<T extends object>(kind: SealKind, sealed: unknown, now = Date.now()): (T & { exp?: number }) | null {
    if (typeof sealed !== "string" || sealed.length === 0 || sealed.length > MAX_SEALED_CHARS) return null;
    const buf = Buffer.from(sealed, "base64url");
    if (buf.length <= 1 + IV_BYTES + TAG_BYTES || buf[0] !== SEAL_VERSION) return null;

    let payload: unknown;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, buf.subarray(1, 1 + IV_BYTES));
      decipher.setAAD(Buffer.from(kind));
      decipher.setAuthTag(buf.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
      const plain = Buffer.concat([decipher.update(buf.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()]);
      payload = JSON.parse(plain.toString("utf8"));
    } catch {
      return null;
    }
    if (typeof payload !== "object" || payload === null) return null;
    const exp = (payload as { exp?: unknown }).exp;
    if (exp !== undefined && (typeof exp !== "number" || exp <= now)) return null;
    return payload as T & { exp?: number };
  }

  /** A keyed hash, for values that must be recomputable but unforgeable. */
  mac(value: string): string {
    return createHmac("sha256", this.macKey).update(value).digest("base64url");
  }
}

// ─── Redirect URIs ──────────────────────────────────────────────────────────

const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 512;
const MAX_CLIENT_NAME_LENGTH = 100;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "filesystem:"]);

/**
 * Why a client may not register this redirect URI, or null if it may.
 *
 * Allowed: any https URL (Claude.ai, ChatGPT), plain http only on loopback
 * (CLI and desktop clients listening on a local port), and a native app's own
 * scheme such as cursor:// (RFC 8252 §7.1). The sign-in page names the
 * destination, so a user can see when a client would send them somewhere odd.
 */
export function redirectUriProblem(uri: string): string | null {
  if (uri.length > MAX_REDIRECT_URI_LENGTH) return `longer than ${MAX_REDIRECT_URI_LENGTH} characters`;
  if (uri.includes("#")) return "must not contain a fragment";
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "not a valid URL";
  }
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:") {
    return LOOPBACK_HOSTS.has(url.hostname) ? null : "plain http is only allowed for localhost";
  }
  if (FORBIDDEN_SCHEMES.has(url.protocol)) return `the ${url.protocol} scheme is not allowed`;
  return null;
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.href;
}

/**
 * Add the issuer to an authorization response (RFC 9207), so a client talking
 * to several servers can tell which one answered. Advertising support promises
 * it on every response, errors included.
 */
export function withIssuer(location: string, issuer: string): string {
  const url = new URL(location);
  if (!url.searchParams.has("iss")) url.searchParams.set("iss", issuer);
  return url.href;
}

// ─── Client ID Metadata Documents ───────────────────────────────────────────
// A client may use an HTTPS URL as its client_id; the document at that URL
// describes it (draft-ietf-oauth-client-id-metadata-document). Claude and
// ChatGPT prefer this to registering, and it costs this server nothing to
// store: the document is fetched when needed and cached briefly.

const CIMD_MAX_BYTES = 5 * 1024;
const CIMD_TIMEOUT_MS = 5_000;
const CIMD_CACHE_DEFAULT_MS = 60 * 60_000;
const CIMD_CACHE_MIN_MS = 60_000;
const CIMD_CACHE_MAX_MS = 24 * 60 * 60_000;
const CIMD_CACHE_ENTRIES = 500;

/** A fetched metadata document and how long it may be cached. */
export interface FetchedMetadata {
  body: unknown;
  maxAgeMs?: number;
}

export type MetadataFetcher = (url: URL) => Promise<FetchedMetadata>;

/** True when a client_id is a metadata document URL rather than one this server issued. */
export function isMetadataDocumentUrl(clientId: string): boolean {
  return clientId.startsWith("https://");
}

/** Why a URL cannot serve as a client_id, or null if it can. */
export function clientIdUrlProblem(clientId: string): string | null {
  if (clientId.length > MAX_REDIRECT_URI_LENGTH) return `longer than ${MAX_REDIRECT_URI_LENGTH} characters`;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return "not a valid URL";
  }
  if (url.protocol !== "https:") return "must use https";
  if (url.username || url.password) return "must not contain credentials";
  if (clientId.includes("#")) return "must not contain a fragment";
  if (url.pathname === "/") return "must have a path";
  // Exact comparison with the document's own client_id only works on one
  // spelling, so dot segments, an uppercase host and the like are refused.
  if (url.href !== clientId) return "must be in canonical form";
  return null;
}

function cacheLifetime(cacheControl: string | null): number | undefined {
  const maxAge = cacheControl?.match(/max-age=(\d+)/i);
  return maxAge ? Number(maxAge[1]) * 1000 : undefined;
}

async function readCapped(response: globalThis.Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new Error(`larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Fetch a metadata document from the internet. The client_id is chosen by
 * whoever starts an authorization, so this is the same guarded fetch as an
 * upload source: public addresses only, no redirects, a short timeout and a
 * small size cap. Nothing fetched is ever relayed back to the caller.
 */
export async function fetchClientMetadata(url: URL): Promise<FetchedMetadata> {
  await assertPublicUrl(url.href, "client metadata document");
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error", // a redirect could land on a private address
    signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await readCapped(response, CIMD_MAX_BYTES);
  return { body: JSON.parse(text), maxAgeMs: cacheLifetime(response.headers.get("cache-control")) };
}

/** What a valid metadata document says, reduced to what this server uses. */
interface MetadataClient {
  redirectUris: string[];
  name: string;
}

/** Check a fetched document against its URL; throws with the reason it is refused. */
export function validateClientMetadata(clientId: string, document: unknown): MetadataClient {
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw new Error("not a JSON object");
  }
  const doc = document as Record<string, unknown>;
  if (doc.client_id !== clientId) throw new Error("its client_id does not match the URL it was fetched from");
  if (doc.client_secret !== undefined || doc.client_secret_expires_at !== undefined) {
    throw new Error("it contains a client secret, which a public document must not");
  }

  const uris = doc.redirect_uris;
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REDIRECT_URIS ||
    !uris.every((uri): uri is string => typeof uri === "string")
  ) {
    throw new Error(`redirect_uris must list between 1 and ${MAX_REDIRECT_URIS} URIs`);
  }
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) throw new Error(`redirect_uri ${JSON.stringify(uri)} is not allowed: ${problem}`);
  }

  // Of the methods the client can use, this server takes only "none": a
  // public client, protected by PKCE. ChatGPT lists several in the plural
  // field; a client that can only authenticate another way is refused.
  const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
    ? doc.token_endpoint_auth_methods_supported
    : typeof doc.token_endpoint_auth_method === "string"
      ? [doc.token_endpoint_auth_method]
      : ["none"];
  if (!methods.includes("none")) {
    throw new Error("it doesn't allow token_endpoint_auth_method 'none', the only one this server accepts");
  }

  const name = typeof doc.client_name === "string" ? doc.client_name.trim().slice(0, MAX_CLIENT_NAME_LENGTH) : "";
  return { redirectUris: uris, name: name || new URL(clientId).hostname };
}

// ─── Single-use codes ───────────────────────────────────────────────────────

/**
 * Remembers which authorization codes have been redeemed, until they expire.
 *
 * This is the one piece of state, and losing it on restart is harmless: a
 * code lives a few minutes and is useless without the PKCE verifier that only
 * the client that started the flow holds.
 */
export class UsedCodes {
  private readonly used = new Map<string, number>();

  /** Returns true the first time a code id is seen, false on any replay. */
  consume(id: string, expiresAt: number): boolean {
    if (this.used.has(id)) return false;
    this.used.set(id, expiresAt);
    return true;
  }

  sweep(now = Date.now()): void {
    for (const [id, expiresAt] of this.used) {
      if (expiresAt <= now) this.used.delete(id);
    }
  }

  get size(): number {
    return this.used.size;
  }
}

// ─── Browser binding ────────────────────────────────────────────────────────
// "Continue with Repliz" sends the user to repliz.com and back, and what comes
// back must be the browser that saw this server's sign-in page. Otherwise
// someone could start a sign-in for a client of their own and send a victim
// straight to the Repliz consent link: the victim would approve this server
// on repliz.com without ever seeing the page that names where they will be
// sent, and the code would land at the attacker's client.
//
// So the sign-in page sets a random id in an HttpOnly, SameSite=Lax cookie,
// and the sealed request carries a MAC of it. Pressing Continue, and the
// return from Repliz, both need that cookie. Lax keeps it off a form posted
// from another site, so no one can press Continue on the user's behalf, while
// it still rides on the top-level redirect back from repliz.com. A browser
// keeps one id for all its sign-ins, so two started in parallel both work.

const BROWSER_ID_BYTES = 24;
const BROWSER_ID_PATTERN = /^[A-Za-z0-9_-]{32}$/;
export const BROWSER_COOKIE_MAX_AGE_S = 60 * 60;

/** The cookie's name; the __Host- prefix pins it to this origin, over https only. */
export function browserCookieName(secure: boolean): string {
  return secure ? "__Host-repliz-signin" : "repliz-signin";
}

/** The browser id in a Cookie header, or undefined when there is none or it is malformed. */
export function browserIdFromCookies(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0 || part.slice(0, index).trim() !== name) continue;
    const value = part.slice(index + 1).trim();
    if (BROWSER_ID_PATTERN.test(value)) return value;
  }
  return undefined;
}

// ─── Provider ───────────────────────────────────────────────────────────────

/** How long the sign-in page stays usable — time to go and find the keys. */
export const SIGN_IN_TTL_MS = 15 * 60_000;
/** Authorization codes are redeemed by the client immediately; this is slack. */
export const CODE_TTL_MS = 5 * 60_000;

/** A registered client, sealed into its own client_id. */
interface ClientRecord {
  /** redirect_uris */
  r: string[];
  /** client_name */
  n?: string;
  /** public client (no secret) */
  pub: boolean;
  /** issued at, seconds */
  iat: number;
}

/** An authorization request waiting on the sign-in form. */
interface SignInRequest {
  /** hash of the client_id — client ids carry metadata and can be long */
  c: string;
  n?: string;
  /** host that published the client's metadata document, for CIMD clients */
  h?: string;
  /** redirect_uri */
  r: string;
  /** PKCE code_challenge */
  ch: string;
  /** state */
  st?: string;
  /** scopes */
  sc: string[];
  /** RFC 8707 resource */
  rs?: string;
  /** MAC of the browser id set with the page; present when Continue with Repliz was offered */
  b?: string;
}

/** A sign-in on its way to Repliz and back, sealed into the OAuth state. */
interface UpstreamState {
  q: SignInRequest;
  /** PKCE code_verifier for the Repliz authorization */
  v: string;
}

/** For which client a grant was made. */
interface GrantBase {
  c: string;
  sc: string[];
  rs?: string;
}

/** A grant made with the keys typed into the sign-in page. */
interface KeysAuth {
  ak: string;
  sk: string;
}

/**
 * A grant made with Continue with Repliz: a connection id that stays the same
 * across refreshes, Repliz's access token, its refresh token, and when the
 * access token expires. Each token of this server carries only the part it needs.
 */
interface LoginAuth {
  u: string;
  at: string;
  rt: string;
  ax: number;
}

type CodeGrant = GrantBase & { r: string; ch: string; /** unique id, for single use */ j: string } & (KeysAuth | LoginAuth);
type AccessGrant = GrantBase & (KeysAuth | Pick<LoginAuth, "u" | "at">);
type RefreshGrant = GrantBase & (KeysAuth | Pick<LoginAuth, "u" | "rt">);

/** An access token opened: the credential to call Repliz with, and whose budget the call counts against. */
export interface TokenCaller {
  creds: ReplizCredentials;
  user: string;
}

/** The access token must not outlive the Repliz token inside it, with this margin. */
const UPSTREAM_EXPIRY_MARGIN_MS = 60_000;
const MIN_ACCESS_TOKEN_MS = 60_000;

export interface ReplizOAuthOptions {
  secret: string;
  /** This authorization server's issuer, exactly as its metadata states it. */
  issuer: string;
  /** The protected MCP endpoint, e.g. https://mcp.repliz.com/mcp. */
  resourceUrl: URL;
  accessTokenMs: number;
  refreshTokenMs: number;
  /** Check keys against Repliz: false when rejected, throws when Repliz is unreachable. */
  verifyCredentials: (creds: ReplizKeys) => Promise<boolean>;
  /** Fetch a client metadata document; defaults to a guarded fetch from the internet. */
  fetchClientMetadata?: MetadataFetcher;
  /** "Continue with Repliz". Without it, the sign-in page offers only the key form. */
  login?: ReplizLogin;
}

export type SignInResult =
  | { type: "redirect"; location: string }
  | { type: "page"; status: number; html: string; setCookie?: string };

function clientHash(clientId: string): string {
  return createHash("sha256").update(clientId).digest("base64url");
}

function keysOf(grant: KeysAuth): ReplizKeys {
  return { accessKey: grant.ak, secretKey: grant.sk };
}

/** Whose budget a grant counts against: the key pair's, or the Repliz connection's. */
function userOf(grant: KeysAuth | Pick<LoginAuth, "u">): string {
  return "ak" in grant ? fingerprint(keysOf(grant)) : `login:${grant.u}`;
}

function formField(form: Record<string, unknown>, name: string): string {
  const value = form[name];
  return typeof value === "string" ? value : "";
}

export class ReplizOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly sealer: Sealer;
  private readonly usedCodes = new UsedCodes();
  private readonly metadataCache = new Map<string, { client: MetadataClient; expiresAt: number }>();
  private readonly metadataInFlight = new Map<string, Promise<MetadataClient | undefined>>();
  private readonly secureCookies: boolean;
  private readonly cookieName: string;

  constructor(private readonly options: ReplizOAuthOptions) {
    this.sealer = new Sealer(options.secret);
    this.secureCookies = new URL(options.issuer).protocol === "https:";
    this.cookieName = browserCookieName(this.secureCookies);
    this.clientsStore = {
      getClient: (clientId) => this.getClient(clientId),
      registerClient: (client) => this.registerClient(client),
    };
  }

  // ── Clients (RFC 7591 dynamic registration, with nothing stored) ──────────

  private registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
    now = Date.now()
  ): OAuthClientInformationFull {
    const redirectUris = client.redirect_uris;
    if (redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError(`redirect_uris must list between 1 and ${MAX_REDIRECT_URIS} URIs.`);
    }
    for (const uri of redirectUris) {
      const problem = redirectUriProblem(uri);
      if (problem) throw new InvalidClientMetadataError(`redirect_uri ${uri} is not allowed: ${problem}.`);
    }

    const record: ClientRecord = {
      r: redirectUris,
      n: client.client_name?.trim().slice(0, MAX_CLIENT_NAME_LENGTH) || undefined,
      pub: client.token_endpoint_auth_method === "none",
      iat: Math.floor(now / 1000),
    };
    const clientId = this.sealer.seal("client", record);
    // Echo the submitted metadata, overridden by what this server actually enforces.
    return { ...client, ...this.clientInfo(clientId, record) };
  }

  private async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    if (isMetadataDocumentUrl(clientId)) {
      const client = await this.metadataClient(clientId);
      return client
        ? {
            client_id: clientId,
            client_name: client.name,
            redirect_uris: client.redirectUris,
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }
        : undefined;
    }
    const record = this.sealer.open<ClientRecord>("client", clientId);
    return record ? this.clientInfo(clientId, record) : undefined;
  }

  /**
   * The client a metadata document describes, from the cache or fetched now.
   * Concurrent requests for one URL share a single fetch. A refused document
   * is logged and treated as an unknown client, which the SDK reports as
   * invalid_client.
   */
  private async metadataClient(clientId: string, now = Date.now()): Promise<MetadataClient | undefined> {
    const cached = this.metadataCache.get(clientId);
    if (cached && cached.expiresAt > now) return cached.client;

    const pending = this.metadataInFlight.get(clientId);
    if (pending) return pending;

    const load = (async () => {
      try {
        const problem = clientIdUrlProblem(clientId);
        if (problem) throw new Error(`the client_id URL ${problem}`);
        const fetched = await (this.options.fetchClientMetadata ?? fetchClientMetadata)(new URL(clientId));
        const client = validateClientMetadata(clientId, fetched.body);
        const lifetime = Math.min(
          CIMD_CACHE_MAX_MS,
          Math.max(CIMD_CACHE_MIN_MS, fetched.maxAgeMs ?? CIMD_CACHE_DEFAULT_MS)
        );
        if (this.metadataCache.size >= CIMD_CACHE_ENTRIES) {
          const oldest = this.metadataCache.keys().next().value;
          if (oldest !== undefined) this.metadataCache.delete(oldest);
        }
        this.metadataCache.delete(clientId);
        this.metadataCache.set(clientId, { client, expiresAt: Date.now() + lifetime });
        return client;
      } catch (err) {
        console.error(
          `[oauth] refused client metadata document ${clientId}: ${err instanceof Error ? err.message : err}`
        );
        return undefined;
      } finally {
        this.metadataInFlight.delete(clientId);
      }
    })();
    this.metadataInFlight.set(clientId, load);
    return load;
  }

  private clientInfo(clientId: string, record: ClientRecord): OAuthClientInformationFull {
    return {
      client_id: clientId,
      client_id_issued_at: record.iat,
      client_name: record.n,
      redirect_uris: record.r,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // The SDK checks secrets sent in the body only, so that is the method on offer.
      token_endpoint_auth_method: record.pub ? "none" : "client_secret_post",
      // Derived rather than stored: the same id always yields the same secret,
      // and only this server can compute it.
      client_secret: record.pub ? undefined : this.sealer.mac(clientId),
      // Never expires (0): with nothing stored, there is no way to issue a replacement.
      client_secret_expires_at: record.pub ? undefined : 0,
    };
  }

  // ── Authorization ─────────────────────────────────────────────────────────

  /** Tokens are only ever minted for this server's own MCP endpoint. */
  private checkResource(resource: URL | undefined): void {
    if (resource !== undefined && resource.origin !== this.options.resourceUrl.origin) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.options.resourceUrl.href}.`);
    }
  }

  // ── The browser binding (see above) ───────────────────────────────────────

  /** The browser id this browser already holds, or a new one to set. */
  private browserFrom(cookieHeader: string | undefined): { id: string; setCookie?: string } {
    const id = browserIdFromCookies(cookieHeader, this.cookieName);
    if (id) return { id };
    const fresh = randomBytes(BROWSER_ID_BYTES).toString("base64url");
    const secure = this.secureCookies ? "; Secure" : "";
    return {
      id: fresh,
      setCookie: `${this.cookieName}=${fresh}; Path=/; Max-Age=${BROWSER_COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Lax${secure}`,
    };
  }

  /** The value a sealed request carries for a browser id. Prefixed, so it can never equal a client secret. */
  private browserMac(id: string): string {
    return this.sealer.mac(`browser:${id}`);
  }

  /** True when the request was sealed for the browser this cookie header comes from. */
  private sameBrowser(request: SignInRequest, cookieHeader: string | undefined): boolean {
    const id = browserIdFromCookies(cookieHeader, this.cookieName);
    return Boolean(id && request.b && this.browserMac(id) === request.b);
  }

  /** The sign-in page for a request, sealed afresh so that it gets the full time to live again. */
  private signInPage(
    request: SignInRequest,
    status: number,
    extra: Pick<SignInPageInput, "accessKey" | "error" | "keysOpen"> = {},
    setCookie?: string
  ): SignInResult {
    return {
      type: "page",
      status,
      setCookie,
      html: renderSignInPage({
        request: this.sealer.seal("signin", request, SIGN_IN_TTL_MS),
        clientName: request.n,
        clientHost: request.h,
        redirectUri: request.r,
        login: Boolean(this.options.login && request.b),
        ...extra,
      }),
    };
  }

  private expiredPage(): SignInResult {
    return {
      type: "page",
      status: 400,
      html: renderMessagePage(
        "This sign-in link has expired",
        "Go back to the app you were connecting from and start connecting again."
      ),
    };
  }

  /** Send the user back to the client, having declined. */
  private declined(request: SignInRequest): SignInResult {
    return {
      type: "redirect",
      location: withParams(request.r, {
        error: "access_denied",
        error_description: "The user declined to connect their Repliz workspace.",
        state: request.st,
        iss: this.options.issuer,
      }),
    };
  }

  /** Send the user back to the client with an authorization code for this grant. */
  private approved(request: SignInRequest, auth: KeysAuth | LoginAuth): SignInResult {
    const grant: CodeGrant = {
      c: request.c,
      sc: request.sc,
      rs: request.rs,
      ...auth,
      r: request.r,
      ch: request.ch,
      j: randomBytes(16).toString("base64url"),
    };
    const code = this.sealer.seal("code", grant, CODE_TTL_MS);
    return {
      type: "redirect",
      location: withParams(request.r, { code, state: request.st, iss: this.options.issuer }),
    };
  }

  // ── Sign-in ───────────────────────────────────────────────────────────────

  /** Show the sign-in page. The SDK has already checked the client, redirect URI, and PKCE parameters. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    const request: SignInRequest = {
      c: clientHash(client.client_id),
      n: client.client_name,
      h: isMetadataDocumentUrl(client.client_id) ? new URL(client.client_id).host : undefined,
      r: params.redirectUri,
      ch: params.codeChallenge,
      st: params.state,
      sc: params.scopes ?? [],
      rs: params.resource?.href,
    };
    let setCookie: string | undefined;
    if (this.options.login) {
      // Express hands the request along with the response; a test's stand-in may not.
      const browser = this.browserFrom((res as Partial<Response>).req?.headers?.cookie);
      request.b = this.browserMac(browser.id);
      setCookie = browser.setCookie;
    }
    const page = this.signInPage(request, 200) as Extract<SignInResult, { type: "page" }>;
    sendPage(res, page.status, page.html, { setCookie });
  }

  /**
   * Handle the sign-in page's forms: Continue with Repliz, the key form, or
   * Cancel. Valid keys redirect back to the client with an authorization code;
   * Continue redirects to the Repliz consent page; anything else shows the
   * page again with the reason.
   *
   * The sealed request in the form is what ties this POST to a genuine
   * authorization request, and it cannot be altered to change the redirect
   * target. The key form needs no CSRF token: the keys exist only in what the
   * user types. Continue is bound to the browser instead (see above).
   */
  async completeSignIn(form: Record<string, unknown>, cookieHeader?: string): Promise<SignInResult> {
    const sealedRequest = formField(form, "request");
    const request = this.sealer.open<SignInRequest>("signin", sealedRequest);
    if (!request) return this.expiredPage();

    const action = formField(form, "action");
    if (action === "cancel") return this.declined(request);
    if (action === "repliz") return this.startLogin(request, cookieHeader);

    const accessKey = formField(form, "access_key").trim();
    const secretKey = formField(form, "secret_key").trim();
    const retry = (status: number, error: string): SignInResult =>
      this.signInPage(request, status, { accessKey, error, keysOpen: true });

    if (!accessKey || !secretKey) return retry(400, "Enter both your Access Key and your Secret Key.");

    let valid: boolean;
    try {
      valid = await this.options.verifyCredentials({ accessKey, secretKey });
    } catch {
      return retry(503, "Couldn't reach Repliz to check these keys. Try again in a moment.");
    }
    if (!valid) {
      return retry(401, "Repliz didn't accept these keys. Copy them again from Settings > Public API in your Repliz workspace.");
    }
    return this.approved(request, { ak: accessKey, sk: secretKey });
  }

  /** Continue with Repliz was pressed: off to the Repliz consent page, with PKCE. */
  private startLogin(request: SignInRequest, cookieHeader: string | undefined): SignInResult {
    const login = this.options.login;
    if (!login || !request.b) {
      return this.signInPage(request, 400, {
        error: "Continue with Repliz isn't available here. Connect with your Access Key and Secret Key instead.",
        keysOpen: true,
      });
    }
    if (!this.sameBrowser(request, cookieHeader)) {
      // Pressed in a browser that never kept this page's cookie — or posted from
      // another site. Show the page again, bound to this browser, so the user
      // can see where it leads before pressing Continue.
      const browser = this.browserFrom(cookieHeader);
      return this.signInPage(
        { ...request, b: this.browserMac(browser.id) },
        400,
        {
          error:
            "Your browser didn't send back this page's sign-in cookie. Allow cookies for this site and press " +
            "Continue with Repliz again, or connect with your keys.",
        },
        browser.setCookie
      );
    }

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state: UpstreamState = { q: request, v: verifier };
    return {
      type: "redirect",
      location: login.authorizeUrl(this.sealer.seal("upstream", state, SIGN_IN_TTL_MS), challenge),
    };
  }

  /**
   * Repliz sent the user back: redeem its code, and send the user on to the
   * client with an authorization code of this server's own. Only the browser
   * that pressed Continue gets that far.
   */
  async completeLogin(query: Record<string, unknown>, cookieHeader?: string): Promise<SignInResult> {
    const login = this.options.login;
    const state = this.sealer.open<UpstreamState>("upstream", formField(query, "state"));
    if (!login || !state) return this.expiredPage();
    const request = state.q;

    if (!this.sameBrowser(request, cookieHeader)) {
      return {
        type: "page",
        status: 403,
        html: renderMessagePage(
          "Finish connecting in the same browser",
          "This sign-in was started in another browser, or this browser didn't keep its cookie. " +
            "Go back to the app you were connecting from and connect again."
        ),
      };
    }

    const error = formField(query, "error");
    if (error === "access_denied") return this.declined(request);
    if (error) {
      const reason = formField(query, "error_description") || error;
      return this.signInPage(request, 400, {
        error: `Repliz couldn't finish signing you in (${reason.slice(0, 200)}). Try again, or connect with your keys.`,
      });
    }

    const code = formField(query, "code");
    if (!code) {
      return this.signInPage(request, 400, { error: "Repliz sent you back without a sign-in code. Try again." });
    }

    let tokens;
    try {
      tokens = await login.exchangeCode(code, state.v);
    } catch (err) {
      if (err instanceof LoginGrantError) {
        return this.signInPage(request, 400, {
          error: "That Repliz sign-in expired before it could be used. Press Continue with Repliz again.",
        });
      }
      if (err instanceof LoginUnavailableError) {
        return this.signInPage(request, 503, {
          error: "Couldn't reach Repliz to finish signing in. Try again in a moment.",
        });
      }
      if (err instanceof LoginSetupError) {
        console.error(`[oauth] Login with Repliz is misconfigured — Repliz refused this server: ${err.message}`);
        return this.signInPage(request, 502, {
          error: "Continue with Repliz isn't working on this server right now. Connect with your keys instead.",
          keysOpen: true,
        });
      }
      throw err;
    }

    return this.approved(request, {
      u: randomBytes(16).toString("base64url"),
      at: tokens.accessToken,
      rt: tokens.refreshToken,
      ax: tokens.expiresAt,
    });
  }

  // ── Tokens ────────────────────────────────────────────────────────────────

  private openCode(client: OAuthClientInformationFull, code: string): CodeGrant & { exp?: number } {
    const grant = this.sealer.open<CodeGrant>("code", code);
    if (!grant) throw new InvalidGrantError("Invalid or expired authorization code.");
    if (grant.c !== clientHash(client.client_id)) {
      throw new InvalidGrantError("This authorization code was issued to another client.");
    }
    return grant;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.openCode(client, authorizationCode).ch;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    // PKCE has already been verified by the SDK against challengeForAuthorizationCode.
    const grant = this.openCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== grant.r) {
      throw new InvalidGrantError("redirect_uri does not match the one used to authorize.");
    }
    this.checkResource(resource);
    if (!this.usedCodes.consume(grant.j, grant.exp ?? Date.now() + CODE_TTL_MS)) {
      throw new InvalidGrantError("This authorization code has already been used.");
    }
    const base: GrantBase = { c: grant.c, sc: grant.sc, rs: grant.rs };
    return "ak" in grant
      ? this.issueTokens(base, { ak: grant.ak, sk: grant.sk })
      : this.issueTokens(base, { u: grant.u, at: grant.at, rt: grant.rt, ax: grant.ax });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    const grant = this.sealer.open<RefreshGrant>("refresh", refreshToken);
    if (!grant || grant.c !== clientHash(client.client_id)) {
      throw new InvalidGrantError("Invalid or expired refresh token.");
    }
    this.checkResource(resource);
    const base: GrantBase = { c: grant.c, sc: grant.sc, rs: grant.rs };

    // The one point where a long-lived grant meets Repliz again: keys rotated
    // or revoked since sign-in, or a connection removed in Repliz, end the
    // connection here, and the client is sent back to the sign-in page.
    if ("ak" in grant) {
      let valid: boolean;
      try {
        valid = await this.options.verifyCredentials(keysOf(grant));
      } catch {
        throw new ServerError("Could not reach the Repliz API to re-check this connection. Try again shortly.");
      }
      if (!valid) {
        throw new InvalidGrantError("Repliz no longer accepts the keys this connection was made with. Connect again.");
      }
      return this.issueTokens(base, { ak: grant.ak, sk: grant.sk });
    }

    const login = this.options.login;
    if (!login) {
      throw new InvalidGrantError("Continue with Repliz is no longer offered by this server. Connect again.");
    }
    try {
      const tokens = await login.refresh(grant.rt);
      return this.issueTokens(base, { u: grant.u, at: tokens.accessToken, rt: tokens.refreshToken, ax: tokens.expiresAt });
    } catch (err) {
      if (err instanceof LoginGrantError) {
        throw new InvalidGrantError(
          "Repliz ended this connection — it was removed under Settings > Connected Apps, or left unused too long. Connect again."
        );
      }
      if (err instanceof LoginSetupError) {
        console.error(`[oauth] Login with Repliz is misconfigured — Repliz refused a refresh: ${err.message}`);
      }
      // Unreachable, or this server's own setup: neither is the user's doing, so the client keeps the connection and retries.
      throw new ServerError("Could not reach Repliz to refresh this connection. Try again shortly.");
    }
  }

  /**
   * A fresh access token, and a fresh refresh token so that a connection in
   * regular use never expires — only one left idle for the refresh lifetime.
   */
  private issueTokens(base: GrantBase, auth: KeysAuth | LoginAuth, now = Date.now()): OAuthTokens {
    let access: AccessGrant;
    let refresh: RefreshGrant;
    let accessMs = this.options.accessTokenMs;
    if ("ak" in auth) {
      access = refresh = { ...base, ak: auth.ak, sk: auth.sk };
    } else {
      access = { ...base, u: auth.u, at: auth.at };
      refresh = { ...base, u: auth.u, rt: auth.rt };
      // Expire before the Repliz token inside does, so the client refreshes
      // rather than calling with a token Repliz has stopped accepting.
      accessMs = Math.max(MIN_ACCESS_TOKEN_MS, Math.min(accessMs, auth.ax - now - UPSTREAM_EXPIRY_MARGIN_MS));
    }
    return {
      access_token: this.sealer.seal("access", access, accessMs, now),
      token_type: "Bearer",
      expires_in: Math.floor(accessMs / 1000),
      refresh_token: this.sealer.seal("refresh", refresh, this.options.refreshTokenMs, now),
      scope: base.sc.length > 0 ? base.sc.join(" ") : undefined,
    };
  }

  /**
   * Whose budget a token request counts against — the key pair, or the Repliz
   * connection, sealed in its authorization code or refresh token — or null
   * when it carries neither or the one it carries does not open. Lets /token
   * be rate limited per user: Claude.ai and ChatGPT redeem every user's tokens
   * from the same few addresses.
   */
  userFromTokenRequest(body: Record<string, unknown>): string | null {
    let grant: CodeGrant | RefreshGrant | null = null;
    if (body.grant_type === "refresh_token" && typeof body.refresh_token === "string") {
      grant = this.sealer.open<RefreshGrant>("refresh", body.refresh_token);
    } else if (body.grant_type === "authorization_code" && typeof body.code === "string") {
      grant = this.sealer.open<CodeGrant>("code", body.code);
    }
    return grant ? userOf(grant) : null;
  }

  /** What an access token stands for, or null if it is invalid or expired. */
  openAccessToken(token: string): TokenCaller | null {
    const grant = this.sealer.open<AccessGrant>("access", token);
    if (!grant) return null;
    return {
      creds: "ak" in grant ? keysOf(grant) : { accessToken: grant.at },
      user: userOf(grant),
    };
  }

  /** The Repliz credential behind an access token, or null if it is invalid or expired. */
  credentialsFromAccessToken(token: string): ReplizCredentials | null {
    return this.openAccessToken(token)?.creds ?? null;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const grant = this.sealer.open<AccessGrant>("access", token);
    if (!grant) throw new InvalidTokenError("Invalid or expired access token.");
    return {
      token,
      // A hash of the client id: the id itself is sealed client metadata.
      clientId: grant.c,
      scopes: grant.sc,
      expiresAt: grant.exp === undefined ? undefined : Math.floor(grant.exp / 1000),
      resource: grant.rs ? new URL(grant.rs) : undefined,
    };
  }

  // No revokeToken: with nothing stored, a revoke endpoint could only pretend.
  // Leaving it out keeps the metadata honest about that. A Login with Repliz
  // connection is revoked where it was granted, in Repliz.

  /** Drop expired single-use bookkeeping, stale metadata documents, and old refresh answers. */
  sweep(now = Date.now()): void {
    this.usedCodes.sweep(now);
    for (const [clientId, entry] of this.metadataCache) {
      if (entry.expiresAt <= now) this.metadataCache.delete(clientId);
    }
    this.options.login?.sweep(now);
  }
}
