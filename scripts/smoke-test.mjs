#!/usr/bin/env node
/**
 * End-to-end smoke test.
 *
 * Starts a stub Repliz API with two distinct workspaces, boots the real server
 * against it, and drives it with a real MCP client. Needs no credentials and no
 * network, so it can run anywhere:
 *
 *   npm run build && npm run smoke
 *
 * The unit tests cover the pure logic; this covers the wiring — that two users
 * stay apart, that every request runs as exactly the keys it carries, that the
 * cap on requests in flight holds, that rate limits follow the user rather than
 * the address, and that the upload guards are actually reachable through the
 * tool surface. Continue with Repliz runs against a stub of the Repliz token
 * endpoint, end to end over HTTP.
 */

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const API_PORT = 3791;
const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
const MCP_PORT = 3792;
const ORIGIN = `http://127.0.0.1:${MCP_PORT}`;
const MCP_URL = `${ORIGIN}/mcp`;
const HEALTH_URL = `${ORIGIN}/health`;

const A = { "X-Repliz-Access-Key": "keyA", "X-Repliz-Secret-Key": "secretA" };
const B = { "X-Repliz-Access-Key": "keyB", "X-Repliz-Secret-Key": "secretB" };
/** A workspace whose API calls take SLOW_MS, to hold requests in flight. */
const S = { "X-Repliz-Access-Key": "keyS", "X-Repliz-Secret-Key": "secretS" };
const SLOW_MS = 400;
const MAX_IN_FLIGHT = 3;
/** A workspace used only to exhaust its own per-user budget. */
const R = { "X-Repliz-Access-Key": "keyR", "X-Repliz-Secret-Key": "secretR" };
const PER_USER_PER_MINUTE = 50;
const VERIFY_PER_IP_PER_MINUTE = 12;
const TOKEN_PER_MINUTE = 60; // TOKEN_REQUESTS_PER_MINUTE in src/http.ts

let failures = 0;
const pass = (m) => console.log("  ✔", m);
const fail = (m) => {
  console.log("  ✘", m);
  failures += 1;
};
const check = (cond, m, detail = "") => (cond ? pass(m) : fail(`${m}${detail ? ` — ${detail}` : ""}`));

// ── Stub Repliz API ────────────────────────────────────────────────────────
const WORKSPACES = {
  "keyA:secretA": { owner: "USER-A", total: 11, secretNote: "A-private" },
  "keyB:secretB": { owner: "USER-B", total: 22, secretNote: "B-private" },
  "keyS:secretS": { owner: "USER-S", total: 33, secretNote: "S-private" },
  "keyR:secretR": { owner: "USER-R", total: 44, secretNote: "R-private" },
};
/** Calls the stub received, per key pair, to see which checks were answered from memory. */
const apiCalls = new Map();

// Login with Repliz on the stub: the token endpoint, and the Bearer tokens it
// mints mapped to a workspace of their own.
const LOGIN = { clientId: "smoke-app", clientSecret: "smoke-app-secret", workspace: { owner: "USER-L", total: 55, secretNote: "L-private" } };
const loginCodes = new Map();
const loginRefresh = new Set();
const loginAccess = new Set();
const loginState = { minted: 0, revoked: false, lastBearer: "" };
/** The user pressed Allow on the Repliz consent page this URL opened. */
const approveOnRepliz = (consent) => {
  const code = `repliz-code-${randomBytes(6).toString("hex")}`;
  loginCodes.set(code, consent.searchParams.get("code_challenge"));
  return code;
};
const sendJson = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
async function loginToken(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = new URLSearchParams(Buffer.concat(chunks).toString());
  if (body.get("client_id") !== LOGIN.clientId || body.get("client_secret") !== LOGIN.clientSecret) {
    return sendJson(res, 401, { error: "invalid_client", error_description: "invalid client_secret" });
  }
  if (body.get("grant_type") === "authorization_code") {
    const challenge = loginCodes.get(body.get("code"));
    loginCodes.delete(body.get("code"));
    const verified = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url") === challenge;
    if (!challenge || !verified || body.get("redirect_uri") !== `${ORIGIN}/oauth/repliz/callback`) {
      return sendJson(res, 400, { error: "invalid_grant", error_description: "invalid or expired code" });
    }
  } else if (loginState.revoked || !loginRefresh.delete(body.get("refresh_token"))) {
    return sendJson(res, 400, { error: "invalid_grant", error_description: "invalid or expired refresh token" });
  }
  loginState.minted += 1;
  const tokens = { access_token: `rplz_at_${loginState.minted}`, refresh_token: `rplz_rt_${loginState.minted}` };
  loginAccess.add(tokens.access_token);
  loginRefresh.add(tokens.refresh_token);
  sendJson(res, 200, { ...tokens, token_type: "Bearer", expires_in: 3600, scope: "profile" });
}

const api = createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/public/oauth/token") return loginToken(req, res);
  const bearer = (req.headers.authorization || "").match(/^Bearer (.+)$/i)?.[1];
  if (bearer) {
    loginState.lastBearer = bearer;
    if (loginState.revoked || !loginAccess.has(bearer)) return sendJson(res, 401, { message: "unauthorize" });
    return sendJson(res, 200, LOGIN.workspace);
  }
  const decoded = Buffer.from(
    (req.headers.authorization || "").replace(/^Basic /i, ""),
    "base64"
  ).toString();
  apiCalls.set(decoded, (apiCalls.get(decoded) ?? 0) + 1);
  const workspace = WORKSPACES[decoded];
  if (!workspace) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "invalid credentials" }));
    return;
  }
  if (workspace.owner === "USER-S") await sleep(SLOW_MS);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(workspace));
});
await new Promise((r) => api.listen(API_PORT, "127.0.0.1", r));

// ── The real server ────────────────────────────────────────────────────────
const server = spawn(process.execPath, ["dist/index.js"], {
  env: {
    ...process.env,
    PORT: String(MCP_PORT),
    REPLIZ_BASE_URL: `http://127.0.0.1:${API_PORT}`,
    REPLIZ_MAX_CONCURRENT_REQUESTS: String(MAX_IN_FLIGHT),
    REPLIZ_RATE_LIMIT_PER_MINUTE: String(PER_USER_PER_MINUTE),
    REPLIZ_VERIFY_LIMIT_PER_MINUTE: String(VERIFY_PER_IP_PER_MINUTE),
    REPLIZ_PUBLIC_URL: ORIGIN,
    REPLIZ_OAUTH_SECRET: "smoke-test-oauth-secret-0123456789abcdef",
    REPLIZ_LOGIN_CLIENT_ID: LOGIN.clientId,
    REPLIZ_LOGIN_CLIENT_SECRET: LOGIN.clientSecret,
    REPLIZ_LOGIN_AUTHORIZE_URL: `${API_ORIGIN}/oauth/authorize`,
    REPLIZ_ACCESS_KEY: "should-be-ignored",
    REPLIZ_SECRET_KEY: "should-be-ignored",
  },
  stdio: ["ignore", "inherit", "pipe"],
});
let serverLog = "";
server.stderr.on("data", (chunk) => { serverLog += chunk; }); // the server logs to stderr

const cleanup = () => {
  server.kill("SIGTERM");
  api.close();
};
process.on("exit", cleanup);

for (let i = 0; i < 50; i += 1) {
  try {
    await fetch(HEALTH_URL);
    break;
  } catch {
    await sleep(100);
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────
async function connect(headers) {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers },
  });
  const client = new Client({ name: "smoke", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}
const callCount = async (client) =>
  (await client.callTool({ name: "repliz_count_accounts", arguments: {} })).content[0].text;
const raw = (headers, body, method = "POST") =>
  fetch(MCP_URL, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
/** Like raw, but waits for the whole body, which for a tool call is an SSE stream. */
const rawText = async (headers, body, method = "POST") => {
  const res = await raw(headers, body, method);
  return { status: res.status, headers: res.headers, text: await res.text() };
};
const health = async () => (await fetch(HEALTH_URL)).json();
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1.0.0" } },
};
const toolCall = (name, args = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

// ── Checks ─────────────────────────────────────────────────────────────────
console.log("\nAuthentication");
try {
  await connect({});
  fail("connected with no credentials");
} catch {
  pass("no credentials is rejected");
}
try {
  await connect({ "X-Repliz-Access-Key": "nope", "X-Repliz-Secret-Key": "nope" });
  fail("connected with invalid credentials");
} catch {
  pass("invalid credentials are rejected, before any server is built");
}
{
  const h = await health();
  check(h.stateless === true && h.inFlight === 0, "rejected attempts hold nothing", `inFlight=${h.inFlight}`);
  check(
    h.baseUrl === `http://127.0.0.1:${API_PORT}`,
    "env credentials are ignored entirely (no single-tenant fallback)"
  );
}

console.log("\nOAuth");
{
  let res;
  const form = (fields) => ({
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });

  // Discovery: a bare request is pointed at the resource metadata.
  res = await raw({}, initialize);
  const challenge = res.headers.get("www-authenticate") ?? "";
  const metadataUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
  check(res.status === 401 && metadataUrl === `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    "401 advertises the resource metadata", challenge);
  const prm = await (await fetch(metadataUrl)).json();
  check(prm.resource === MCP_URL && prm.authorization_servers?.length === 1, "resource metadata names this server");
  const as = await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
  check(as.registration_endpoint && as.authorization_endpoint && as.token_endpoint,
    "authorization server metadata lists register, authorize and token");
  check(as.revocation_endpoint === undefined, "no revocation endpoint is claimed (tokens are stateless)");
  check(as.client_id_metadata_document_supported === true, "Client ID Metadata Documents are advertised");
  check(as.authorization_response_iss_parameter_supported === true, "RFC 9207 issuer identification is advertised");
  check(prm.authorization_servers[0] === as.issuer, "resource and server metadata agree on the issuer");

  // Registration.
  const redirectUri = "http://localhost:9999/callback";
  res = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "Smoke", token_endpoint_auth_method: "none" }),
  });
  const client = await res.json();
  check(res.status === 201 && client.client_id, "a client registers itself", `got ${res.status}`);
  res = await fetch(as.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://evil.example.com/cb"], token_endpoint_auth_method: "none" }),
  });
  check(res.status === 400, "a plain-http, non-local redirect URI is refused", `got ${res.status}`);

  // Authorization with PKCE.
  const startSignIn = async (verifier) => {
    const authorize = new URL(as.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "smoke-state",
      resource: MCP_URL,
    }).toString();
    const page = await fetch(authorize);
    const html = await page.text();
    return { page, html, request: html.match(/name="request" value="([^"]+)"/)?.[1] };
  };
  const verifier = randomBytes(32).toString("base64url");
  const { page, request } = await startSignIn(verifier);
  check(page.status === 200 && request, "authorize shows the sign-in page", `got ${page.status}`);
  check(/frame-ancestors 'none'/.test(page.headers.get("content-security-policy") ?? ""), "the sign-in page cannot be framed");

  res = await fetch(`${ORIGIN}/oauth/login`, form({ request, access_key: "keyA", secret_key: "wrong" }));
  check(res.status === 401 && /accept these keys/.test(await res.text()), "wrong keys re-show the form", `got ${res.status}`);

  res = await fetch(`${ORIGIN}/oauth/login`, form({ request, access_key: "keyA", secret_key: "secretA" }));
  const location = new URL(res.headers.get("location") ?? "http://invalid/");
  const code = location.searchParams.get("code");
  check(res.status === 303 && location.href.startsWith(redirectUri) && code, "valid keys redirect back with a code", `got ${res.status}`);
  check(location.searchParams.get("state") === "smoke-state", "the state round-trips");
  check(location.searchParams.get("iss") === as.issuer, "the redirect carries the issuer (RFC 9207)");

  // An error the SDK's handler redirects with itself must carry the issuer too.
  const foreign = new URL(as.authorization_endpoint);
  foreign.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: "x".repeat(43),
    code_challenge_method: "S256",
    state: "s2",
    resource: "https://elsewhere.example.com/mcp",
  }).toString();
  res = await fetch(foreign, { redirect: "manual" });
  const errorLocation = new URL(res.headers.get("location") ?? "http://invalid/");
  check(
    errorLocation.searchParams.get("error") === "invalid_target" && errorLocation.searchParams.get("iss") === as.issuer,
    "an error redirect carries the issuer too",
    errorLocation.search
  );

  // A metadata-document client_id is fetched, but never from a private address.
  const cimd = new URL(as.authorization_endpoint);
  cimd.search = new URLSearchParams({
    response_type: "code",
    client_id: "https://127.0.0.1/client.json",
    redirect_uri: "https://127.0.0.1/cb",
    code_challenge: "x".repeat(43),
    code_challenge_method: "S256",
  }).toString();
  res = await fetch(cimd, { redirect: "manual" });
  check(res.status === 400 && /invalid_client/.test(await res.text()), "a metadata document on a private address is refused", `got ${res.status}`);

  const tokenRequest = (fields) =>
    fetch(as.token_endpoint, { ...form({ client_id: client.client_id, ...fields }), redirect: "follow" });
  res = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: "wrong-verifier-".repeat(4), redirect_uri: redirectUri });
  check(res.status === 400, "a wrong PKCE verifier is refused", `got ${res.status}`);
  res = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, resource: MCP_URL });
  const tokens = await res.json();
  check(res.status === 200 && tokens.access_token && tokens.refresh_token, "the code buys access and refresh tokens", `got ${res.status}`);
  check(!JSON.stringify(tokens).includes("secretA"), "tokens do not expose the keys");
  res = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri });
  check(res.status === 400, "an authorization code works only once", `got ${res.status}`);

  // Using the token.
  const oauthA = await connect({ Authorization: `Bearer ${tokens.access_token}` });
  const viaToken = await callCount(oauthA.client);
  check(viaToken.includes("USER-A") && !viaToken.includes("USER-B"), "the access token reaches the signed-in user's workspace");

  res = await raw({ Authorization: "Bearer not-a-real-token" }, initialize);
  check(res.status === 401 && /error="invalid_token"/.test(res.headers.get("www-authenticate") ?? ""),
    "a forged token gets invalid_token", `got ${res.status}`);
  const fallback = await rawText({ Authorization: "Bearer not-a-real-token", ...A }, toolCall("repliz_count_accounts"));
  check(fallback.status === 200 && fallback.text.includes("USER-A"),
    "header keys still work beside an unrecognised Bearer token", `got ${fallback.status}`);

  res = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  const refreshed = await res.json();
  check(res.status === 200 && refreshed.access_token !== tokens.access_token, "a refresh token buys a new access token");
  const afterRefresh = await rawText({ Authorization: `Bearer ${refreshed.access_token}` }, toolCall("repliz_count_accounts"));
  check(afterRefresh.status === 200 && afterRefresh.text.includes("USER-A"),
    "the refreshed token reaches the same workspace", `got ${afterRefresh.status}`);

  // /token is budgeted per user: Claude.ai and ChatGPT refresh everyone's
  // tokens from the same few addresses. Grants that do not open share their
  // address's budget, and exhausting it must not block a real user's refresh.
  // The budget earns requests back as the loop runs, so send until refused.
  let lastGarbage = 0;
  for (let i = 0; i < TOKEN_PER_MINUTE * 2 && lastGarbage !== 429; i += 1) {
    lastGarbage = (await tokenRequest({ grant_type: "refresh_token", refresh_token: `garbage-${i}` })).status;
  }
  check(lastGarbage === 429, "unopenable grants are rate limited per address", `got ${lastGarbage}`);
  res = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token });
  check(res.status === 200, "a real user's refresh is still served from that address", `got ${res.status}`);

  await oauthA.client.close();
}

console.log("\nContinue with Repliz");
{
  const as = await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
  const redirectUri = "http://localhost:9998/callback";
  const client = await (
    await fetch(as.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "Smoke Login", token_endpoint_auth_method: "none" }),
    })
  ).json();
  const post = (fields, cookie) =>
    fetch(`${ORIGIN}/oauth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) },
      body: new URLSearchParams(fields).toString(),
      redirect: "manual",
    });
  const tokenRequest = (fields) =>
    fetch(as.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, ...fields }).toString(),
    });

  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(as.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "login-state",
    resource: MCP_URL,
  }).toString();
  let res = await fetch(authorize);
  const html = await res.text();
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  const request = html.match(/name="request" value="([^"]+)"/)?.[1];
  check(res.status === 200 && /value="repliz"/.test(html) && /name="access_key"/.test(html),
    "the sign-in page offers Continue with Repliz beside the keys", `got ${res.status}`);
  check(/^repliz-signin=/.test(cookie ?? "") && /HttpOnly/.test(res.headers.get("set-cookie") ?? ""),
    "the page binds itself to the browser with an HttpOnly cookie", res.headers.get("set-cookie") ?? "none");

  res = await post({ request, action: "repliz" });
  check(res.status === 400 && /sign-in cookie/.test(await res.text()),
    "Continue without the page's cookie shows the page again instead of leaving", `got ${res.status}`);

  res = await post({ request, action: "repliz" }, cookie);
  const consent = new URL(res.headers.get("location") ?? "http://invalid/");
  check(res.status === 303 && consent.href.startsWith(`${API_ORIGIN}/oauth/authorize?`) &&
    consent.searchParams.get("client_id") === LOGIN.clientId &&
    consent.searchParams.get("redirect_uri") === `${ORIGIN}/oauth/repliz/callback` &&
    consent.searchParams.get("code_challenge_method") === "S256",
    "Continue goes to the Repliz consent page, with PKCE", `got ${res.status} ${consent.href.slice(0, 80)}`);

  // The user presses Allow on repliz.com and is sent back.
  const callback = new URL(`${ORIGIN}/oauth/repliz/callback`);
  callback.search = new URLSearchParams({ code: approveOnRepliz(consent), state: consent.searchParams.get("state") }).toString();
  res = await fetch(callback, { redirect: "manual" });
  check(res.status === 403 && loginState.minted === 0,
    "the return from Repliz is refused in a browser without the cookie, before any code is redeemed", `got ${res.status}`);
  res = await fetch(callback, { redirect: "manual", headers: { Cookie: cookie } });
  const back = new URL(res.headers.get("location") ?? "http://invalid/");
  const code = back.searchParams.get("code");
  check(res.status === 303 && back.href.startsWith(redirectUri) && code && back.searchParams.get("state") === "login-state" &&
    back.searchParams.get("iss") === as.issuer,
    "the return from Repliz goes on to the client with a code, the state and the issuer", `got ${res.status}`);

  res = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, resource: MCP_URL });
  const tokens = await res.json();
  check(res.status === 200 && tokens.access_token && tokens.refresh_token && !JSON.stringify(tokens).includes("rplz_"),
    "the code buys tokens that keep Repliz's sealed", `got ${res.status}`);
  check(tokens.expires_in <= 3540, "the access token expires before the Repliz token inside it", `expires_in=${tokens.expires_in}`);

  const viaLogin = await rawText({ Authorization: `Bearer ${tokens.access_token}` }, toolCall("repliz_count_accounts"));
  check(viaLogin.status === 200 && viaLogin.text.includes("USER-L") && !viaLogin.text.includes("USER-A") &&
    loginState.lastBearer === "rplz_at_1",
    "tool calls reach the Repliz workspace with the Repliz access token", `got ${viaLogin.status}`);

  res = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  const refreshed = await res.json();
  const retried = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  check(res.status === 200 && retried.status === 200 && loginState.minted === 2,
    "a refresh rotates the Repliz tokens, and a retried refresh is answered without rotating again",
    `got ${res.status}/${retried.status}, minted=${loginState.minted}`);
  const afterRefresh = await rawText({ Authorization: `Bearer ${refreshed.access_token}` }, toolCall("repliz_count_accounts"));
  check(afterRefresh.status === 200 && afterRefresh.text.includes("USER-L") && loginState.lastBearer === "rplz_at_2",
    "the refreshed token calls Repliz with the new Repliz token", `got ${afterRefresh.status}`);

  // The user removes the connection in Repliz.
  loginState.revoked = true;
  res = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token });
  check(res.status === 400 && (await res.json()).error === "invalid_grant",
    "once removed in Repliz, the connection ends at the next refresh", `got ${res.status}`);
}

console.log("\nIsolation");
const a = await connect(A);
const b = await connect(B);
check(a.transport.sessionId === undefined && b.transport.sessionId === undefined, "no session id is issued");
const [ra, rb] = [await callCount(a.client), await callCount(b.client)];
check(ra.includes("USER-A") && !ra.includes("USER-B"), "user A sees only their own workspace");
check(rb.includes("USER-B") && !rb.includes("USER-A"), "user B sees only their own workspace");
let interleaved = true;
for (let i = 0; i < 5; i += 1) {
  const [x, y] = await Promise.all([callCount(a.client), callCount(b.client)]);
  if (!x.includes("USER-A") || !y.includes("USER-B")) interleaved = false;
}
check(interleaved, "five interleaved rounds show no cross-talk");

console.log("\nStateless");
const OLD_SID = "11111111-2222-3333-4444-555555555555";
let res = await raw({ "Mcp-Session-Id": OLD_SID }, toolCall("repliz_count_accounts"));
check(res.status === 401, "a session id alone grants nothing", `got ${res.status}`);
{
  const init = await rawText(A, initialize);
  check(init.status === 200 && init.headers.get("mcp-session-id") === null,
    "initialize answers without issuing a session id", `got ${init.status}`);
  const cold = await rawText(B, toolCall("repliz_count_accounts"));
  check(cold.status === 200 && cold.text.includes("USER-B"), "a tool call needs no initialize first", `got ${cold.status}`);
  // A client still holding an id from before the switch must keep working, and
  // the id must not decide whose workspace it reaches — only the keys do.
  const leftover = await rawText({ "Mcp-Session-Id": OLD_SID, ...B }, toolCall("repliz_count_accounts"));
  check(leftover.status === 200 && leftover.text.includes("USER-B") && !leftover.text.includes("USER-A"),
    "a leftover session id is ignored; the call runs as the keys it carries", `got ${leftover.status}`);
}
res = await fetch(MCP_URL, { method: "GET", headers: { Accept: "text/event-stream", ...A } });
check(res.status === 405 && res.headers.get("allow") === "POST", "GET answers 405, with nothing to stream", `got ${res.status}`);
await res.body?.cancel().catch(() => {});
res = await raw(A, undefined, "DELETE");
check(res.status === 405, "DELETE answers 405, with no session to end", `got ${res.status}`);

console.log("\nTool surface");
const { tools } = await a.client.listTools();
check(tools.length === 186, `all 186 tools are registered`, `got ${tools.length}`);
const annotated = (name) => tools.find((t) => t.name === name)?.annotations ?? {};
check(tools.every((t) => typeof t.annotations?.readOnlyHint === "boolean"), "every tool says whether it only reads");
check(annotated("repliz_list_accounts").readOnlyHint === true, "listing accounts is read-only");
check(
  annotated("repliz_reply_comment").readOnlyHint === false && annotated("repliz_reply_comment").destructiveHint === false,
  "replying to a comment is a write, but additive"
);
check(annotated("repliz_delete_account").destructiveHint === true, "deleting an account is destructive");
const upload = tools.find((t) => t.name === "repliz_upload_file");
const params = Object.keys(upload?.inputSchema?.properties ?? {});
check(!params.includes("localPath"), "the upload tool exposes no local filesystem path");
check(params.includes("sourceUrl"), "the upload tool takes a public source URL");

const foreign = await a.client.callTool({
  name: "repliz_upload_file",
  arguments: { uploadUrl: "https://evil.example.com/collect", sourceUrl: "https://example.com/a.mp4", mimetype: "video/mp4" },
});
check(/not a Repliz storage host/.test(foreign.content[0].text), "uploads to a foreign host are refused");

const ssrf = await a.client.callTool({
  name: "repliz_upload_file",
  arguments: {
    uploadUrl: "https://repliz.x.r2.cloudflarestorage.com/y?sig=1",
    sourceUrl: "http://169.254.169.254/latest/meta-data/",
    mimetype: "text/plain",
  },
});
check(/private address/.test(ssrf.content[0].text), "fetching a cloud metadata address is refused");

console.log("\nCapacity");
await a.client.close();
await b.client.close();
{
  // Warm the auth cache, so the burst below waits only on the slow tool call.
  await rawText(S, toolCall("repliz_count_accounts"));
  const burst = await Promise.all(
    Array.from({ length: MAX_IN_FLIGHT + 1 }, () => rawText(S, toolCall("repliz_count_accounts")))
  );
  const served = burst.filter((r) => r.status === 200 && r.text.includes("USER-S")).length;
  const refused = burst.filter((r) => r.status === 503 && /too many requests in progress/.test(r.text)).length;
  check(served === MAX_IN_FLIGHT && refused === 1,
    `${MAX_IN_FLIGHT} requests in flight are served and one more is refused`, `served=${served} refused=${refused}`);
  const h = await health();
  check(h.inFlight === 0, "every slot is given back once responses are sent", `inFlight=${h.inFlight}`);
  const after = await rawText(S, toolCall("repliz_count_accounts"));
  check(after.status === 200, "a request after the burst is served again", `got ${after.status}`);
}

// Last: it uses up this address's budget for checking unfamiliar keys.
console.log("\nRate limits");
{
  // Rejected keys are remembered briefly, so a client retrying them costs one
  // Repliz call, not one per request.
  const X = { "X-Repliz-Access-Key": "keyX", "X-Repliz-Secret-Key": "bad" };
  const first = await rawText(X, toolCall("repliz_count_accounts"));
  const second = await rawText(X, toolCall("repliz_count_accounts"));
  check(first.status === 401 && second.status === 401 && apiCalls.get("keyX:bad") === 1,
    "rejected keys are answered from memory the second time", `calls=${apiCalls.get("keyX:bad")}`);

  // One user exhausting their budget does not touch another's from the same
  // address — the whole point, since hosted clients share a few addresses.
  // The budget earns requests back as the loop runs, so send until refused and
  // allow for what was earned meanwhile.
  let served = 0;
  let refusal = null;
  const started = Date.now();
  for (let i = 0; i < PER_USER_PER_MINUTE * 3 && !refusal; i += 1) {
    const r = await rawText(R, toolCall("repliz_count_accounts"));
    if (r.status === 200) served += 1;
    else refusal = r;
  }
  const earned = Math.ceil(((Date.now() - started) / 60_000) * PER_USER_PER_MINUTE);
  check(refusal?.status === 429 && served >= PER_USER_PER_MINUTE && served <= PER_USER_PER_MINUTE + earned,
    `a user is held to ${PER_USER_PER_MINUTE} requests a minute`, `served=${served} earned=${earned} last=${refusal?.status}`);
  const wait = Number(refusal?.headers.get("retry-after"));
  check(wait >= 1 && wait <= Math.ceil(60 / PER_USER_PER_MINUTE) && /Nothing in this request was run/.test(refusal?.text ?? ""),
    "the refusal says nothing ran and when to retry", `retry-after=${wait}`);
  await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  const retried = await rawText(R, toolCall("repliz_count_accounts"));
  check(retried.status === 200 && retried.text.includes("USER-R"),
    "a refused user is served again once Retry-After has passed", `got ${retried.status}`);
  check(/\[limit\] access key keyR via headers, .*: refused 1 request over 50\/min/.test(serverLog) && !serverLog.includes("secretR"),
    "the log names the user over their limit by access key, never the secret");
  const other = await rawText(B, toolCall("repliz_count_accounts"));
  check(other.status === 200 && other.text.includes("USER-B"),
    "another user from the same address is unaffected", `got ${other.status}`);

  // Made-up keys each cost a Repliz check, so those alone are counted per address.
  let rejected = 0;
  let refusedAt = -1;
  for (let i = 0; i < VERIFY_PER_IP_PER_MINUTE * 2 && refusedAt < 0; i += 1) {
    const r = await rawText({ "X-Repliz-Access-Key": `made-up-${i}`, "X-Repliz-Secret-Key": "x" }, toolCall("repliz_count_accounts"));
    if (r.status === 401) rejected += 1;
    if (r.status === 429 && /unrecognised keys/.test(r.text)) refusedAt = i;
  }
  check(refusedAt >= 0 && rejected < VERIFY_PER_IP_PER_MINUTE,
    "an address cycling through made-up keys is cut off", `rejected=${rejected} refusedAt=${refusedAt}`);
  const verified = await rawText(A, toolCall("repliz_count_accounts"));
  check(verified.status === 200 && verified.text.includes("USER-A"),
    "keys already verified keep working from that address", `got ${verified.status}`);
}

console.log(failures === 0 ? "\nSmoke test OK.\n" : `\nSmoke test FAILED (${failures}).\n`);
cleanup();
process.exit(failures === 0 ? 0 : 1);
