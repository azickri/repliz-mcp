/**
 * The client side of Login with Repliz: what it sends to the Repliz token
 * endpoint, and how it reads the answer. The difference between "sign in
 * again" and "try again later" decides whether a user is signed out, so each
 * kind of failure is pinned here.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  LoginGrantError,
  LoginSetupError,
  LoginUnavailableError,
  REFRESH_REPLAY_MS,
  ReplizLogin,
} from "../src/repliz-login.js";

const TOKEN_URL = new URL("https://api.repliz.com/public/oauth/token");

function makeLogin(respond: (body: URLSearchParams) => Response | Promise<Response>, clientSecret?: string) {
  const calls: { url: string; body: URLSearchParams; init: RequestInit }[] = [];
  const login = new ReplizLogin({
    clientId: "rplz_mcp",
    clientSecret,
    authorizeUrl: new URL("https://repliz.com/oauth/authorize?lang=id"),
    tokenUrl: TOKEN_URL,
    scopes: ["profile", "comment:write"],
    redirectUri: "https://mcp.repliz.com/oauth/repliz/callback",
    fetch: async (url, init) => {
      const body = new URLSearchParams(String(init?.body ?? ""));
      calls.push({ url: String(url), body, init: init ?? {} });
      return respond(body);
    },
  });
  return { login, calls };
}

const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const tokens = (n = 1) =>
  json(200, { access_token: `at-${n}`, token_type: "Bearer", expires_in: 3600, refresh_token: `rt-${n}`, scope: "profile" });

describe("ReplizLogin", () => {
  test("builds the consent URL from the authorize URL, keeping what it already had", () => {
    const { login } = makeLogin(() => tokens());
    const url = new URL(login.authorizeUrl("sealed-state", "c".repeat(43)));
    assert.equal(url.origin + url.pathname, "https://repliz.com/oauth/authorize");
    assert.equal(url.searchParams.get("lang"), "id");
    assert.equal(url.searchParams.get("client_id"), "rplz_mcp");
    assert.equal(url.searchParams.get("redirect_uri"), "https://mcp.repliz.com/oauth/repliz/callback");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("scope"), "profile comment:write");
    assert.equal(url.searchParams.get("state"), "sealed-state");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  });

  test("redeems a code with its verifier, the callback, and the client credentials", async () => {
    const { login, calls } = makeLogin(() => tokens(), "shh");
    const before = Date.now();
    const result = await login.exchangeCode("the-code", "the-verifier");
    assert.equal(result.accessToken, "at-1");
    assert.equal(result.refreshToken, "rt-1");
    assert.ok(result.expiresAt >= before + 3_600_000 && result.expiresAt <= Date.now() + 3_600_000);
    const { url, body, init } = calls[0];
    assert.equal(url, TOKEN_URL.href);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.deepEqual(Object.fromEntries(body), {
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: "https://mcp.repliz.com/oauth/repliz/callback",
      code_verifier: "the-verifier",
      client_id: "rplz_mcp",
      client_secret: "shh",
    });
  });

  test("a public app sends no client secret", async () => {
    const { login, calls } = makeLogin(() => tokens());
    await login.refresh("rt-0");
    assert.equal(calls[0].body.has("client_secret"), false);
    assert.equal(calls[0].body.get("grant_type"), "refresh_token");
  });

  test("tells a refused grant from an outage from a setup problem", async () => {
    const cases: Array<[string, () => Response | Promise<Response>, new (...args: never[]) => Error]> = [
      ["invalid_grant", () => json(400, { error: "invalid_grant", error_description: "invalid or expired code" }), LoginGrantError],
      ["invalid_client", () => json(401, { error: "invalid_client", error_description: "invalid client_secret" }), LoginSetupError],
      ["invalid_request", () => json(400, { error: "invalid_request", error_description: "redirect_uri is required" }), LoginSetupError],
      ["rate limited", () => json(429, { code: 429, message: "too many token requests" }), LoginUnavailableError],
      ["a proxy's 502 page", () => new Response("<html>Bad Gateway</html>", { status: 502 }), LoginUnavailableError],
      ["no tokens in a 200", () => json(200, { token_type: "Bearer" }), LoginUnavailableError],
      ["a network failure", () => Promise.reject(new TypeError("fetch failed")), LoginUnavailableError],
    ];
    for (const [name, respond, kind] of cases) {
      const { login } = makeLogin(respond);
      await assert.rejects(login.exchangeCode("c", "v"), kind, name);
    }
  });

  test("an hour is assumed when Repliz leaves out expires_in", async () => {
    const { login } = makeLogin(() => json(200, { access_token: "a", refresh_token: "r" }));
    const result = await login.exchangeCode("c", "v");
    assert.ok(Math.abs(result.expiresAt - (Date.now() + 3_600_000)) < 1_000);
  });

  test("a refresh is answered once: shared while in flight, replayed for the reuse window", async () => {
    let n = 0;
    const { login, calls } = makeLogin(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return tokens(++n);
    });
    const [a, b] = await Promise.all([login.refresh("rt-0"), login.refresh("rt-0")]);
    const c = await login.refresh("rt-0");
    assert.equal(calls.length, 1);
    assert.deepEqual([a.accessToken, b.accessToken, c.accessToken], ["at-1", "at-1", "at-1"]);

    await login.refresh("rt-other");
    assert.equal(calls.length, 2, "another token is its own call");

    const later = Date.now() + REFRESH_REPLAY_MS + 1;
    login.sweep(later);
    await login.refresh("rt-0", later);
    assert.equal(calls.length, 3, "after the window, Repliz is asked again");
  });

  test("a failed refresh is not replayed", async () => {
    let fail = true;
    const { login, calls } = makeLogin(() =>
      fail ? json(503, { message: "maintenance" }) : tokens()
    );
    await assert.rejects(login.refresh("rt-0"), LoginUnavailableError);
    fail = false;
    assert.equal((await login.refresh("rt-0")).accessToken, "at-1");
    assert.equal(calls.length, 2);
  });
});
