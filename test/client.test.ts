/**
 * The Repliz API client: which credential goes out in which header, and what a
 * credential check makes of each answer. Saying "bad keys" for an outage, or
 * "outage" for a plan that lacks a section, sends the user the wrong way.
 */

import { test, describe, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { ReplizClient } from "../src/client.js";

const BASE = "https://api.repliz.com";

/** Answers every fetch with `status`, recording what was asked. */
function stubFetch(status: number | Error) {
  const calls: { url: string; authorization: string }[] = [];
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), authorization: (init.headers as Record<string, string>).Authorization });
    if (status instanceof Error) throw status;
    return new Response(JSON.stringify(status < 300 ? { total: 1 } : { code: status, message: "nope" }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  return calls;
}

afterEach(() => mock.restoreAll());

describe("ReplizClient", () => {
  test("sends a key pair as Basic auth, and checks it against the account count", async () => {
    const calls = stubFetch(200);
    assert.equal(await new ReplizClient({ accessKey: "ak", secretKey: "sk", baseUrl: BASE }).verifyCredentials(), true);
    assert.equal(calls[0].url, `${BASE}/public/account/count`);
    assert.equal(calls[0].authorization, `Basic ${Buffer.from("ak:sk").toString("base64")}`);
  });

  test("sends a Login with Repliz token as a Bearer token, and checks it against the profile", async () => {
    const calls = stubFetch(200);
    assert.equal(await new ReplizClient({ accessToken: "rplz_at_1", baseUrl: BASE }).verifyCredentials(), true);
    assert.equal(calls[0].url, `${BASE}/public/me`);
    assert.equal(calls[0].authorization, "Bearer rplz_at_1");
  });

  test("a 401 or 403 means the credential was refused", async () => {
    for (const status of [401, 403]) {
      stubFetch(status);
      assert.equal(await new ReplizClient({ accessKey: "ak", secretKey: "sk", baseUrl: BASE }).verifyCredentials(), false);
      mock.restoreAll();
    }
  });

  test("a 402 means the credential is good and only the plan is short", async () => {
    stubFetch(402);
    assert.equal(await new ReplizClient({ accessKey: "ak", secretKey: "sk", baseUrl: BASE }).verifyCredentials(), true);
  });

  test("an outage throws instead of passing for a verdict", async () => {
    stubFetch(502);
    await assert.rejects(new ReplizClient({ accessKey: "ak", secretKey: "sk", baseUrl: BASE }).verifyCredentials());
    mock.restoreAll();
    stubFetch(new TypeError("fetch failed"));
    await assert.rejects(new ReplizClient({ accessToken: "t", baseUrl: BASE }).verifyCredentials());
  });
});
