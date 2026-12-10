/**
 * The Repliz MCP server, served over Streamable HTTP for many users at once.
 *
 * A user connects by pointing their MCP client at https://<host>/mcp and
 * either sending their own Repliz Access Key and Secret Key as headers, or —
 * when OAuth is configured — clicking "Connect" and, on the sign-in page,
 * either continuing with their Repliz account (when Login with Repliz is
 * configured) or typing those keys once. Nothing else is installed or
 * configured on their side.
 *
 * The server is stateless: it keeps no MCP sessions. Every request carries the
 * caller's credentials and is answered by a fresh MCP server built for them,
 * which is thrown away once the response is sent. Building one takes about a
 * millisecond, and in exchange there is nothing to cap, evict, expire, or lose
 * on restart — a thousand connected users cost no more memory than ten, and
 * several processes can serve the same users without sharing anything.
 *
 * Four rules keep an internet-facing endpoint honest:
 *
 *   - Credentials are verified against the Repliz API *before* any work is done
 *     for a request, so an anonymous caller cannot make the server allocate.
 *     Successes are cached briefly, so this is rarely a network call.
 *   - Each request runs as exactly the credentials it carries. There is no
 *     session id to leak or replay.
 *   - Requests in flight are capped, so memory stays bounded under any load.
 *   - Requests are rate limited per user. Only credential checks for keys not
 *     yet verified are limited per address: hosted clients send every user's
 *     traffic from a few shared IPs, and must not throttle users for each other.
 */

import express, { type Request, type Response, type NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { TooManyRequestsError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { ReplizClient } from "./client.js";
import { createReplizServer, prepareToolList } from "./server.js";
import {
  allowedOrigins,
  bearerTokenFromHeaders,
  credentialsFromHeaders,
  getBaseUrl,
  isReplizKeys,
  maxConcurrentRequests,
  oauthSettings,
  port,
  rateLimitPerMinute,
  replizLoginSettings,
  requestTimeoutMs,
  trustProxySetting,
  verifyLimitPerMinute,
  type ReplizCredentials,
} from "./config.js";
import { ReplizOAuthProvider, withIssuer, type SignInResult } from "./oauth.js";
import { LOGIN_CALLBACK_PATH, SIGN_IN_PATH, renderMessagePage, sendPage } from "./oauth-page.js";
import { AuthCache, InFlightLimiter, RateLimiter, RefusalLog, fingerprint } from "./guards.js";
import { ReplizLogin } from "./repliz-login.js";

const MCP_PATH = "/mcp";
const SWEEP_INTERVAL_MS = 60_000;
/**
 * Each sign-in attempt costs a Repliz API call. The form is posted from the
 * user's own browser, so unlike /mcp and /token it can be counted per address.
 */
const SIGN_IN_ATTEMPTS_PER_MINUTE = 10;
/** Token requests per user per minute. A connection in use refreshes about once an hour. */
const TOKEN_REQUESTS_PER_MINUTE = 60;
/**
 * How long a rejected key pair is answered from memory. Short, so keys that
 * were rejected only because they had just been created are not refused long.
 */
const REJECTED_CACHE_MS = 60_000;

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: "2.0" as const, error: { code, message }, id: null };
}

/** "1 second", "3 seconds": how long a refused caller should wait, for messages. */
function seconds(n: number): string {
  return n === 1 ? "1 second" : `${n} seconds`;
}

/**
 * How the caller identified themselves on this request. `user` is whose
 * budget the request counts against: the key pair, or for Login with Repliz
 * the connection, which keeps its id while its tokens rotate.
 */
type Caller =
  | { kind: "user"; creds: ReplizCredentials; viaOAuth: boolean; user: string }
  | { kind: "bad-token" }
  | { kind: "anonymous" };

const BAD_TOKEN_MESSAGE = "Unauthorized: the access token is invalid or has expired.";

export async function runHttp(): Promise<void> {
  const baseUrl = getBaseUrl();
  const listenPort = port();
  // Throws on a half-finished OAuth setup, so it fails here rather than at a user's first connect.
  const oauth = oauthSettings();
  const loginSettings = replizLoginSettings();
  if (loginSettings && !oauth) {
    throw new Error(
      "REPLIZ_LOGIN_CLIENT_ID is set but OAuth is off. Continue with Repliz is part of the OAuth sign-in, " +
        "so it also needs REPLIZ_OAUTH_SECRET and REPLIZ_PUBLIC_URL."
    );
  }

  const app = express();
  // Decides which address the per-address limits count against — see the
  // config helper for why this must match the deployment.
  app.set("trust proxy", trustProxySetting());
  app.use(express.json({ limit: "4mb" }));

  const origins = allowedOrigins();
  if (origins.length > 0) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const origin = req.headers.origin;
      if (origins.includes("*")) {
        res.setHeader("Access-Control-Allow-Origin", "*");
      } else if (origin && origins.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Repliz-Access-Key, X-Repliz-Secret-Key, Mcp-Session-Id, Mcp-Protocol-Version"
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      // Browser clients cannot find the OAuth sign-in without reading this.
      res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate");
      if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
      }
      next();
    });
  }

  const inFlight = new InFlightLimiter();
  const authCache = new AuthCache();
  const rejectedCache = new AuthCache(() => REJECTED_CACHE_MS);
  // Claude.ai and ChatGPT call from a few shared addresses on behalf of all
  // their users, so a per-address budget would let one busy user throttle
  // everyone else behind the same IP. Budgets follow the user's keys; only the
  // work an unverified caller can trigger is counted per address.
  const userLimiter = new RateLimiter();
  const verifyLimiter = new RateLimiter(verifyLimitPerMinute);
  const tokenLimiter = new RateLimiter(() => TOKEN_REQUESTS_PER_MINUTE);
  const signInLimiter = new RateLimiter(() => SIGN_IN_ATTEMPTS_PER_MINUTE);
  // Who /mcp refuses for going over their budget, logged at most once a minute
  // per user, so the operator can find a runaway script's owner.
  const refusals = new RefusalLog();
  const logRefused = (label: string, refused: number) =>
    console.warn(`[limit] ${label}: refused ${refused} request${refused === 1 ? "" : "s"} over ${rateLimitPerMinute()}/min`);

  /** What is remembered about a key pair: accepted, rejected, or undefined if neither. */
  function knownVerdict(hash: string): boolean | undefined {
    if (authCache.has(hash)) return true;
    if (rejectedCache.has(hash)) return false;
    return undefined;
  }

  /**
   * Check a key pair against the Repliz API, remembering the answer so a
   * user costs one check per cache window rather than one per request.
   * Returns false only when Repliz rejects the keys; other failures throw, so
   * an outage is never reported as bad keys.
   */
  async function checkCredentials(creds: ReplizCredentials): Promise<boolean> {
    const hash = fingerprint(creds);
    const known = knownVerdict(hash);
    if (known !== undefined) return known;
    const valid = await new ReplizClient({ ...creds, baseUrl }).verifyCredentials();
    (valid ? authCache : rejectedCache).add(hash);
    return valid;
  }

  // ── OAuth (optional) ──────────────────────────────────────────────────────
  // Discovery metadata, /register, /authorize and /token come from the SDK's
  // router, which must sit at the root; the sign-in forms post to SIGN_IN_PATH,
  // and Repliz sends Continue with Repliz back to LOGIN_CALLBACK_PATH.
  let provider: ReplizOAuthProvider | undefined;
  let resourceMetadataUrl: string | undefined;
  if (oauth) {
    const resourceUrl = new URL(MCP_PATH, oauth.publicUrl);
    // The SDK publishes the issuer as the URL's href; RFC 9207 needs the same string.
    const issuer = oauth.publicUrl.href;
    resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
    const login = loginSettings
      ? new ReplizLogin({
          ...loginSettings,
          redirectUri: new URL(LOGIN_CALLBACK_PATH, oauth.publicUrl).href,
          timeoutMs: requestTimeoutMs(),
        })
      : undefined;
    const oauthProvider = new ReplizOAuthProvider({
      secret: oauth.secret,
      issuer,
      resourceUrl,
      accessTokenMs: oauth.accessTokenMs,
      refreshTokenMs: oauth.refreshTokenMs,
      verifyCredentials: checkCredentials,
      login,
    });
    provider = oauthProvider;

    // The SDK's router serves this document too, but has no way to advertise
    // Client ID Metadata Documents or RFC 9207. Registered first, this answers.
    const authServerMetadata = {
      ...createOAuthMetadata({ provider: oauthProvider, issuerUrl: oauth.publicUrl }),
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
    app.get("/.well-known/oauth-authorization-server", (_req: Request, res: Response) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.json(authServerMetadata);
    });

    // RFC 9207 promises the issuer on every authorization response. Ours carry
    // it already; this adds it to the error redirects the SDK sends itself.
    app.use("/authorize", (_req: Request, res: Response, next: NextFunction) => {
      const redirect = res.redirect.bind(res) as (status: number, url: string) => void;
      const addIssuer = (url: string) => {
        try {
          return withIssuer(url, issuer);
        } catch {
          return url;
        }
      };
      res.redirect = ((statusOrUrl: number | string, url?: string) =>
        typeof statusOrUrl === "number"
          ? redirect(statusOrUrl, addIssuer(url ?? ""))
          : redirect(302, addIssuer(statusOrUrl))) as Response["redirect"];
      next();
    });

    // Claude.ai and ChatGPT redeem every user's codes and refresh tokens from
    // a few shared addresses, so the SDK's own /token limit — 50 per address
    // per 15 minutes — would start refusing refreshes once a few hundred users
    // are connected. This replaces it with a budget per user, found from the
    // keys or Repliz connection sealed in the grant; a grant that does not open
    // counts against its address, and costs no more than a failed decryption.
    app.post(
      new URL(authServerMetadata.token_endpoint).pathname,
      express.urlencoded({ extended: false }),
      (req: Request, res: Response, next: NextFunction) => {
        const user = oauthProvider.userFromTokenRequest(req.body ?? {});
        const key = user ? `user:${user}` : `ip:${req.ip ?? "unknown"}`;
        if (!tokenLimiter.take(key)) {
          const wait = tokenLimiter.retryAfterSeconds(key);
          res.setHeader("Retry-After", String(wait));
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.status(429).json(new TooManyRequestsError(`Too many token requests. Retry in ${seconds(wait)}.`).toResponseObject());
          return;
        }
        next();
      }
    );

    app.use(
      mcpAuthRouter({
        provider: oauthProvider,
        issuerUrl: oauth.publicUrl,
        resourceServerUrl: resourceUrl,
        resourceName: "Repliz",
        tokenOptions: { rateLimit: false },
      })
    );

    /**
     * Answer a sign-in step. Each costs at most one Repliz call and is posted
     * or followed by the user's own browser, so unlike /mcp and /token it is
     * counted per address.
     */
    const signInStep = async (req: Request, res: Response, step: () => Promise<SignInResult>) => {
      const address = req.ip ?? "unknown";
      if (!signInLimiter.take(address)) {
        const wait = signInLimiter.retryAfterSeconds(address);
        res.setHeader("Retry-After", String(wait));
        sendPage(res, 429, renderMessagePage("Too many attempts", `Wait ${seconds(wait)}, then try again.`));
        return;
      }
      try {
        const result = await step();
        if (result.type === "redirect") {
          res.setHeader("Cache-Control", "no-store");
          res.redirect(303, result.location);
        } else {
          sendPage(res, result.status, result.html, { setCookie: result.setCookie });
        }
      } catch (err) {
        // Express 4 does not catch async errors; an escape here would take the process down.
        console.error(`[oauth] sign-in failed: ${err instanceof Error ? err.message : err}`);
        sendPage(res, 500, renderMessagePage("Something went wrong", "Go back to the app and try connecting again."));
      }
    };

    app.post(SIGN_IN_PATH, express.urlencoded({ extended: false, limit: "16kb" }), (req: Request, res: Response) =>
      signInStep(req, res, () => oauthProvider.completeSignIn(req.body ?? {}, req.headers.cookie))
    );

    if (login) {
      app.get(LOGIN_CALLBACK_PATH, (req: Request, res: Response) =>
        signInStep(req, res, () => oauthProvider.completeLogin(req.query, req.headers.cookie))
      );
    }
  }

  const noCredentialsMessage = oauth
    ? "Unauthorized: connect with OAuth, or provide your Repliz credentials via 'Authorization: Basic <base64(accessKey:secretKey)>' or the 'X-Repliz-Access-Key' and 'X-Repliz-Secret-Key' headers."
    : "Unauthorized: provide your Repliz credentials via 'Authorization: Basic <base64(accessKey:secretKey)>' or the 'X-Repliz-Access-Key' and 'X-Repliz-Secret-Key' headers.";

  /**
   * Work out who is calling: an OAuth access token first, then keys sent as
   * headers. With OAuth off, a Bearer header is ignored exactly as before, so
   * a client that sends one alongside X-Repliz headers keeps working.
   */
  function identify(req: Request): Caller {
    const token = provider ? bearerTokenFromHeaders(req.headers) : null;
    const opened = token !== null ? provider!.openAccessToken(token) : null;
    if (opened) return { kind: "user", creds: opened.creds, viaOAuth: true, user: opened.user };

    const headerCreds = credentialsFromHeaders(req.headers);
    if (headerCreds) return { kind: "user", creds: headerCreds, viaOAuth: false, user: fingerprint(headerCreds) };
    return token !== null ? { kind: "bad-token" } : { kind: "anonymous" };
  }

  /**
   * Who a caller is, for the log: enough for the operator to find the account
   * in Repliz, never a secret. A key pair shows the start of its access key, the
   * public half; a Login with Repliz connection shows the id this server gave it.
   */
  function describeCaller(req: Request, caller: Extract<Caller, { kind: "user" }>): string {
    const who = isReplizKeys(caller.creds)
      ? `access key ${caller.creds.accessKey.slice(0, 8)}${caller.creds.accessKey.length > 8 ? "…" : ""}`
      : caller.user;
    const via = caller.viaOAuth ? "OAuth" : "headers";
    return `${who} via ${via}, ip ${req.ip ?? "unknown"}, ua ${JSON.stringify((req.get("user-agent") ?? "").slice(0, 120))}`;
  }

  /**
   * Reply 401. When OAuth is on, the WWW-Authenticate header is how a client
   * discovers the sign-in flow; `invalid_token` tells it to refresh or sign in again.
   */
  function unauthorized(res: Response, message: string, tokenError?: "invalid_token"): void {
    if (resourceMetadataUrl) {
      const params = tokenError ? `error="${tokenError}", ` : "";
      res.setHeader("WWW-Authenticate", `Bearer ${params}resource_metadata="${resourceMetadataUrl}"`);
    }
    res.status(401).json(jsonRpcError(-32001, message));
  }

  // Drop expired credential checks and rate-limit windows, so these maps stay
  // as small as the current traffic rather than growing with every caller seen.
  const sweeper = setInterval(() => {
    authCache.sweep();
    rejectedCache.sweep();
    userLimiter.sweep();
    verifyLimiter.sweep();
    tokenLimiter.sweep();
    signInLimiter.sweep();
    for (const { label, refused } of refusals.sweep()) logRefused(label, refused);
    provider?.sweep();
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();

  // Every POST is handled on its own, whatever it carries — initialize, a tool
  // call, a notification — and whether or not the client sends an
  // Mcp-Session-Id left over from before this server went stateless.
  app.post(MCP_PATH, async (req: Request, res: Response) => {
    const caller = identify(req);
    if (caller.kind === "bad-token") {
      unauthorized(res, BAD_TOKEN_MESSAGE, "invalid_token");
      return;
    }
    if (caller.kind === "anonymous") {
      unauthorized(res, noCredentialsMessage);
      return;
    }
    const { creds } = caller;
    const hash = fingerprint(creds);

    if (rateLimitPerMinute() > 0 && !userLimiter.take(caller.user)) {
      const wait = userLimiter.retryAfterSeconds(caller.user);
      const label = describeCaller(req, caller);
      const refused = refusals.count(caller.user, label);
      if (refused > 0) logRefused(label, refused);
      res.setHeader("Retry-After", String(wait));
      // Say whose limit this is and that nothing ran: a model told only "too
      // many requests" blamed Repliz and gave up on a delete it could have
      // sent again a second later.
      res
        .status(429)
        .json(
          jsonRpcError(
            -32029,
            `Too Many Requests: this connection made more than its ${rateLimitPerMinute()} requests a minute to the Repliz MCP server. ` +
              `Nothing in this request was run, so it is safe to send again: retry in ${seconds(wait)}.`
          )
        );
      return;
    }
    // Checking keys against Repliz is the one thing a caller without valid keys
    // can make this server do, so that alone is budgeted per address — keys
    // already verified (or already rejected) are answered from memory and free.
    const address = req.ip ?? "unknown";
    if (knownVerdict(hash) === undefined && !verifyLimiter.take(address)) {
      const wait = verifyLimiter.retryAfterSeconds(address);
      res.setHeader("Retry-After", String(wait));
      res
        .status(429)
        .json(jsonRpcError(-32029, `Too Many Requests: too many unrecognised keys from this address. Retry in ${seconds(wait)}.`));
      return;
    }

    const release = inFlight.acquire();
    if (!release) {
      res.setHeader("Retry-After", "5");
      res
        .status(503)
        .json(jsonRpcError(-32000, "Server busy: too many requests in progress. Retry in a few seconds."));
      return;
    }
    // 'close' fires both when the response is sent and when the client hangs
    // up first, so the slot is always given back.
    let closed = false;
    res.on("close", () => {
      closed = true;
      release();
    });

    // Verify before allocating anything: an unverified caller must not be able
    // to make the server build an MCP server.
    let valid: boolean;
    try {
      valid = await checkCredentials(creds);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res
        .status(503)
        .json(
          jsonRpcError(-32002, `Could not reach the Repliz API to verify credentials: ${message}`)
        );
      return;
    }
    if (!valid) {
      if (caller.viaOAuth) {
        // The keys sealed in this token were rotated or revoked since sign-in,
        // or the Login with Repliz connection was removed in Repliz.
        unauthorized(
          res,
          isReplizKeys(creds)
            ? "Unauthorized: Repliz no longer accepts the keys this connection was made with. Connect again."
            : "Unauthorized: Repliz no longer accepts this connection — it may have been removed under Settings > Connected Apps in Repliz. Connect again.",
          "invalid_token"
        );
      } else {
        res
          .status(401)
          .json(
            jsonRpcError(
              -32001,
              "Unauthorized: the Repliz Access Key / Secret Key were rejected by the Repliz API. Check them in your Repliz workspace under Settings > Public API."
            )
          );
      }
      return;
    }
    // The client gave up while its keys were being checked; nobody is listening.
    if (closed) return;

    // A server and transport for this one request, bound to these credentials
    // and dropped with the response. No session id is issued, so the client
    // sends its credentials again next time and gets a fresh pair.
    const server = createReplizServer(new ReplizClient({ ...creds, baseUrl }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void server.close().catch(() => {
        /* already closed */
      });
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      // Express 4 does not catch async errors; an escape here would take the process down.
      console.error(`[mcp] request failed: ${err instanceof Error ? err.message : err}`);
      if (!res.headersSent) res.status(500).json(jsonRpcError(-32603, "Internal server error."));
    }
  });

  // GET would open a stream for server-initiated messages, and DELETE would end
  // a session. With no sessions there is nothing to stream or end, and the
  // spec's answer for both is 405, which clients handle by carrying on.
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.setHeader("Allow", "POST");
    res.status(405).json(jsonRpcError(-32000, "Method Not Allowed: this server is stateless; send requests with POST."));
  };
  app.get(MCP_PATH, methodNotAllowed);
  app.delete(MCP_PATH, methodNotAllowed);

  app.get("/health", (_req, res) => {
    const memory = process.memoryUsage();
    res.json({
      status: "ok",
      baseUrl,
      oauth: Boolean(provider),
      loginWithRepliz: Boolean(provider && loginSettings),
      stateless: true,
      inFlight: inFlight.size,
      maxConcurrentRequests: maxConcurrentRequests(),
      rateLimitPerUserPerMinute: rateLimitPerMinute(),
      verifyLimitPerIpPerMinute: verifyLimitPerMinute(),
      rssMb: Math.round(memory.rss / 1024 / 1024),
      heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  // The tool list is the same for everyone, so it is worked out once here
  // rather than on every tools/list. If that fails the server still starts,
  // and each request works the list out for itself as before.
  try {
    await prepareToolList();
  } catch (err) {
    console.error(`[mcp] could not prepare the tool list: ${err instanceof Error ? err.message : err}`);
  }

  const httpServer = app.listen(listenPort, () => {
    console.error(
      `Repliz MCP server listening on :${listenPort}${MCP_PATH} (Repliz API: ${baseUrl}).\n` +
        `  Auth: each user sends their own keys, verified against the Repliz API.\n` +
        (oauth
          ? `  OAuth: on, issuer ${oauth.publicUrl.origin} — ${oauth.accessTokenMs / 60_000} min access, ` +
            `${oauth.refreshTokenMs / 86_400_000} day refresh tokens.\n` +
            (loginSettings
              ? `  Continue with Repliz: on, client ${loginSettings.clientId} via ${loginSettings.authorizeUrl.origin}.\n`
              : `  Continue with Repliz: off (set REPLIZ_LOGIN_CLIENT_ID to offer it beside the keys).\n`)
          : `  OAuth: off (set REPLIZ_OAUTH_SECRET and REPLIZ_PUBLIC_URL to enable).\n`) +
        `  Stateless: no sessions are kept between requests.\n` +
        `  Limits: ${maxConcurrentRequests()} requests in flight, ` +
        `${rateLimitPerMinute() ? `${rateLimitPerMinute()} req/min per user` : "no per-user limit"}, ` +
        `${verifyLimitPerMinute()} key checks/min per IP.`
    );
  });

  // Without this, failing to bind surfaces as an unhandled 'error' event and a
  // raw stack trace, which under a process manager becomes a restart loop that
  // says nothing useful about the cause.
  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `Port ${listenPort} is already in use. Another instance may be running — ` +
          `stop it, or set PORT to a free port.`
      );
    } else if (err.code === "EACCES") {
      console.error(`Not allowed to bind port ${listenPort}. Ports below 1024 need extra privileges.`);
    } else {
      console.error(`Could not listen on port ${listenPort}: ${err.message}`);
    }
    process.exit(1);
  });

  // Let a container or PM2 stop cleanly instead of being killed mid-request.
  const shutdown = (signal: string) => {
    console.error(`Received ${signal}, shutting down...`);
    clearInterval(sweeper);
    // Stops accepting connections and waits for requests in flight to finish.
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
