/**
 * Credential parsing is the front door of this server, and the tunables decide
 * how much memory a stranger can make it hold. Both are pinned here.
 */

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  allowedOrigins,
  bearerTokenFromHeaders,
  credentialsFromHeaders,
  getBaseUrl,
  maxConcurrentRequests,
  maxUploadBytes,
  oauthSettings,
  port,
  rateLimitPerMinute,
  REPLIZ_LOGIN_SCOPES,
  replizLoginSettings,
  trustProxySetting,
  verifyLimitPerMinute,
} from "../src/config.js";

const ENV_KEYS = [
  "REPLIZ_BASE_URL",
  "REPLIZ_MAX_CONCURRENT_REQUESTS",
  "REPLIZ_RATE_LIMIT_PER_MINUTE",
  "REPLIZ_VERIFY_LIMIT_PER_MINUTE",
  "REPLIZ_MAX_UPLOAD_MB",
  "REPLIZ_ALLOWED_ORIGINS",
  "REPLIZ_TRUST_PROXY",
  "REPLIZ_PUBLIC_URL",
  "REPLIZ_OAUTH_SECRET",
  "REPLIZ_OAUTH_ACCESS_TOKEN_MINUTES",
  "REPLIZ_OAUTH_REFRESH_TOKEN_DAYS",
  "REPLIZ_LOGIN_CLIENT_ID",
  "REPLIZ_LOGIN_CLIENT_SECRET",
  "REPLIZ_LOGIN_AUTHORIZE_URL",
  "REPLIZ_LOGIN_SCOPES",
  "PORT",
];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const basic = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

describe("credentialsFromHeaders", () => {
  test("reads an Authorization: Basic header", () => {
    assert.deepEqual(credentialsFromHeaders({ authorization: basic("key", "secret") }), {
      accessKey: "key",
      secretKey: "secret",
    });
  });

  test("accepts any capitalisation of the Basic scheme", () => {
    assert.deepEqual(credentialsFromHeaders({ authorization: basic("k", "s").replace("Basic", "BASIC") }), {
      accessKey: "k",
      secretKey: "s",
    });
  });

  test("keeps colons that belong to the secret", () => {
    // Only the first colon separates the pair; the rest is part of the secret.
    assert.deepEqual(credentialsFromHeaders({ authorization: basic("key", "a:b:c") }), {
      accessKey: "key",
      secretKey: "a:b:c",
    });
  });

  test("reads the explicit X-Repliz headers", () => {
    assert.deepEqual(
      credentialsFromHeaders({
        "x-repliz-access-key": "  key  ",
        "x-repliz-secret-key": "  secret  ",
      }),
      { accessKey: "key", secretKey: "secret" }
    );
  });

  test("prefers Authorization when both forms are present", () => {
    const creds = credentialsFromHeaders({
      authorization: basic("from-auth", "s1"),
      "x-repliz-access-key": "from-header",
      "x-repliz-secret-key": "s2",
    });
    assert.equal(creds?.accessKey, "from-auth");
  });

  test("falls back to the X-Repliz pair when Authorization is not Basic", () => {
    assert.deepEqual(
      credentialsFromHeaders({
        authorization: "Bearer sometoken",
        "x-repliz-access-key": "key",
        "x-repliz-secret-key": "secret",
      }),
      { accessKey: "key", secretKey: "secret" }
    );
  });

  test("takes the first value when a header is repeated", () => {
    assert.deepEqual(
      credentialsFromHeaders({
        "x-repliz-access-key": ["key", "other"],
        "x-repliz-secret-key": ["secret", "other"],
      }),
      { accessKey: "key", secretKey: "secret" }
    );
  });

  const rejected: Array<[string, Record<string, string | string[] | undefined>]> = [
    ["no headers at all", {}],
    ["only an access key", { "x-repliz-access-key": "key" }],
    ["only a secret key", { "x-repliz-secret-key": "secret" }],
    ["blank values", { "x-repliz-access-key": "   ", "x-repliz-secret-key": "   " }],
    ["Bearer token alone", { authorization: "Bearer abc" }],
    ["Basic with no colon", { authorization: `Basic ${Buffer.from("nocolon").toString("base64")}` }],
    ["Basic with an empty user", { authorization: `Basic ${Buffer.from(":secret").toString("base64")}` }],
    ["Basic with an empty secret", { authorization: `Basic ${Buffer.from("key:").toString("base64")}` }],
    ["Basic with undecodable payload", { authorization: "Basic !!!not-base64!!!" }],
  ];
  for (const [name, headers] of rejected) {
    test(`returns null for ${name}`, () => assert.equal(credentialsFromHeaders(headers), null));
  }
});

describe("getBaseUrl", () => {
  test("defaults to the Repliz production API", () => {
    assert.equal(getBaseUrl(), "https://api.repliz.com");
  });

  test("honours an override and strips trailing slashes", () => {
    process.env.REPLIZ_BASE_URL = "https://staging.example.com///";
    assert.equal(getBaseUrl(), "https://staging.example.com");
  });
});

describe("tunables", () => {
  test("use their documented defaults when unset", () => {
    assert.equal(port(), 3000);
    assert.equal(maxConcurrentRequests(), 500);
    assert.equal(rateLimitPerMinute(), 0);
    assert.equal(verifyLimitPerMinute(), 300);
    assert.equal(maxUploadBytes(), 100 * 1024 * 1024);
    assert.deepEqual(allowedOrigins(), []);
  });

  test("read valid overrides", () => {
    process.env.REPLIZ_MAX_CONCURRENT_REQUESTS = "1000";
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "600";
    process.env.REPLIZ_VERIFY_LIMIT_PER_MINUTE = "1000";
    assert.equal(maxConcurrentRequests(), 1000);
    assert.equal(rateLimitPerMinute(), 600);
    assert.equal(verifyLimitPerMinute(), 1000);
  });

  test("ignore nonsense rather than starting with a broken limit", () => {
    // A typo must not disable the cap that bounds memory.
    for (const bad of ["abc", "-1", "0", "", "   ", "NaN"]) {
      process.env.REPLIZ_MAX_CONCURRENT_REQUESTS = bad;
      assert.equal(maxConcurrentRequests(), 500, `"${bad}" should fall back to the default`);
    }
  });

  test("take 0 as no per-user limit, and nonsense as that default", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "0";
    assert.equal(rateLimitPerMinute(), 0);
    for (const bad of ["abc", "-1", "", "NaN"]) {
      process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = bad;
      assert.equal(rateLimitPerMinute(), 0, `"${bad}" should fall back to the default`);
    }
  });

  test("truncate a fractional value instead of rejecting it", () => {
    process.env.REPLIZ_MAX_CONCURRENT_REQUESTS = "10.9";
    assert.equal(maxConcurrentRequests(), 10);
  });
});

describe("allowedOrigins", () => {
  test("splits and trims a comma-separated list", () => {
    process.env.REPLIZ_ALLOWED_ORIGINS = " https://claude.ai , https://chatgpt.com ";
    assert.deepEqual(allowedOrigins(), ["https://claude.ai", "https://chatgpt.com"]);
  });

  test("drops empty entries", () => {
    process.env.REPLIZ_ALLOWED_ORIGINS = "https://a.com,,";
    assert.deepEqual(allowedOrigins(), ["https://a.com"]);
  });
});

describe("trustProxySetting", () => {
  test("defaults to loopback, which suits Nginx on the same host", () => {
    assert.equal(trustProxySetting(), "loopback");
  });

  test("understands booleans, hop counts and subnet lists", () => {
    process.env.REPLIZ_TRUST_PROXY = "true";
    assert.equal(trustProxySetting(), true);
    process.env.REPLIZ_TRUST_PROXY = "FALSE";
    assert.equal(trustProxySetting(), false);
    process.env.REPLIZ_TRUST_PROXY = "2";
    assert.equal(trustProxySetting(), 2);
    process.env.REPLIZ_TRUST_PROXY = "10.0.0.0/8";
    assert.equal(trustProxySetting(), "10.0.0.0/8");
  });
});

describe("bearerTokenFromHeaders", () => {
  test("reads an Authorization: Bearer header in any capitalisation", () => {
    assert.equal(bearerTokenFromHeaders({ authorization: "Bearer abc.def" }), "abc.def");
    assert.equal(bearerTokenFromHeaders({ authorization: "bearer abc" }), "abc");
  });

  test("ignores Basic credentials and malformed values", () => {
    assert.equal(bearerTokenFromHeaders({ authorization: basic("k", "s") }), null);
    assert.equal(bearerTokenFromHeaders({ authorization: "Bearer" }), null);
    assert.equal(bearerTokenFromHeaders({ authorization: "Bearer a b" }), null);
    assert.equal(bearerTokenFromHeaders({}), null);
  });
});

describe("oauthSettings", () => {
  const SECRET = "x".repeat(32);

  test("is off when no secret is set", () => {
    process.env.REPLIZ_PUBLIC_URL = "https://mcp.repliz.com";
    assert.equal(oauthSettings(), null);
  });

  test("reads the public URL, secret, and token lifetimes", () => {
    process.env.REPLIZ_OAUTH_SECRET = SECRET;
    process.env.REPLIZ_PUBLIC_URL = "https://mcp.repliz.com/";
    const settings = oauthSettings();
    assert.equal(settings?.publicUrl.origin, "https://mcp.repliz.com");
    assert.equal(settings?.accessTokenMs, 60 * 60_000);
    assert.equal(settings?.refreshTokenMs, 30 * 86_400_000);

    process.env.REPLIZ_OAUTH_ACCESS_TOKEN_MINUTES = "15";
    process.env.REPLIZ_OAUTH_REFRESH_TOKEN_DAYS = "7";
    assert.equal(oauthSettings()?.accessTokenMs, 15 * 60_000);
    assert.equal(oauthSettings()?.refreshTokenMs, 7 * 86_400_000);
  });

  test("accepts plain http only for localhost", () => {
    process.env.REPLIZ_OAUTH_SECRET = SECRET;
    process.env.REPLIZ_PUBLIC_URL = "http://localhost:5301";
    assert.equal(oauthSettings()?.publicUrl.origin, "http://localhost:5301");
  });

  // A half-finished setup must stop the server at startup, not at a user's first connect.
  const broken: Array<[string, string | undefined, string | undefined, RegExp]> = [
    ["a short secret", "too-short", "https://mcp.repliz.com", /at least 32/],
    ["a secret without a public URL", SECRET, undefined, /REPLIZ_PUBLIC_URL is not/],
    ["an unparseable public URL", SECRET, "not a url", /not a valid URL/],
    ["a public URL with a path", SECRET, "https://mcp.repliz.com/mcp", /no path/],
    ["a plain-http public host", SECRET, "http://mcp.repliz.com", /https/],
  ];
  for (const [name, secret, url, message] of broken) {
    test(`throws on ${name}`, () => {
      if (secret !== undefined) process.env.REPLIZ_OAUTH_SECRET = secret;
      if (url !== undefined) process.env.REPLIZ_PUBLIC_URL = url;
      assert.throws(() => oauthSettings(), message);
    });
  }
});

describe("replizLoginSettings", () => {
  test("is off without a client id", () => {
    process.env.REPLIZ_LOGIN_CLIENT_SECRET = "orphan";
    assert.equal(replizLoginSettings(), null);
  });

  test("defaults to the Repliz website, the API's token endpoint, and every scope", () => {
    process.env.REPLIZ_LOGIN_CLIENT_ID = " rplz_mcp ";
    process.env.REPLIZ_LOGIN_CLIENT_SECRET = "shh";
    const settings = replizLoginSettings();
    assert.equal(settings?.clientId, "rplz_mcp");
    assert.equal(settings?.clientSecret, "shh");
    assert.equal(settings?.authorizeUrl.href, "https://repliz.com/oauth/authorize");
    assert.equal(settings?.tokenUrl.href, "https://api.repliz.com/public/oauth/token");
    assert.deepEqual(settings?.scopes, REPLIZ_LOGIN_SCOPES);
    assert.ok(REPLIZ_LOGIN_SCOPES.includes("schedule:write") && REPLIZ_LOGIN_SCOPES.includes("storage:write"));
    // A write scope stands in for its read in Repliz, so only research, which has no write, is asked to read.
    assert.deepEqual(REPLIZ_LOGIN_SCOPES.filter((scope) => scope.endsWith(":read")), ["research:read"]);
  });

  test("follows REPLIZ_BASE_URL for the token endpoint, and takes a narrower scope list", () => {
    process.env.REPLIZ_LOGIN_CLIENT_ID = "rplz_mcp";
    process.env.REPLIZ_BASE_URL = "https://api.staging.repliz.com/";
    process.env.REPLIZ_LOGIN_SCOPES = "profile, comment:write  schedule:read";
    const settings = replizLoginSettings();
    assert.equal(settings?.tokenUrl.href, "https://api.staging.repliz.com/public/oauth/token");
    assert.deepEqual(settings?.scopes, ["profile", "comment:write", "schedule:read"]);
    assert.equal(settings?.clientSecret, undefined, "a public app has no secret");
  });

  test("refuses a consent page that is not https, except on localhost", () => {
    process.env.REPLIZ_LOGIN_CLIENT_ID = "rplz_mcp";
    process.env.REPLIZ_LOGIN_AUTHORIZE_URL = "http://repliz.com/oauth/authorize";
    assert.throws(() => replizLoginSettings(), /https/);
    process.env.REPLIZ_LOGIN_AUTHORIZE_URL = "not a url";
    assert.throws(() => replizLoginSettings(), /not a valid URL/);
    process.env.REPLIZ_LOGIN_AUTHORIZE_URL = "http://localhost:5173/oauth/authorize";
    assert.equal(replizLoginSettings()?.authorizeUrl.host, "localhost:5173");
  });
});
