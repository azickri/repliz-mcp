/**
 * The bounds that keep a stateless endpoint cheap: credential fingerprints for
 * the auth cache, the rate limiters, and the cap on requests in flight.
 */

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { AuthCache, InFlightLimiter, RateLimiter, RefusalLog, fingerprint } from "../src/guards.js";

const ENV_KEYS = [
  "REPLIZ_MAX_CONCURRENT_REQUESTS",
  "REPLIZ_RATE_LIMIT_PER_MINUTE",
  "REPLIZ_AUTH_CACHE_MINUTES",
];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("fingerprint", () => {
  test("is stable for the same credentials", () => {
    const a = fingerprint({ accessKey: "key", secretKey: "secret" });
    const b = fingerprint({ accessKey: "key", secretKey: "secret" });
    assert.equal(a, b);
  });

  test("differs when either half differs", () => {
    const base = fingerprint({ accessKey: "key", secretKey: "secret" });
    assert.notEqual(base, fingerprint({ accessKey: "key2", secretKey: "secret" }));
    assert.notEqual(base, fingerprint({ accessKey: "key", secretKey: "secret2" }));
  });

  test("does not collide across a shifted split of the same characters", () => {
    // Without the length prefix, ("ab","c") and ("a","bc") would hash the same
    // and one pair could ride the other's cached verification.
    assert.notEqual(
      fingerprint({ accessKey: "ab", secretKey: "c" }),
      fingerprint({ accessKey: "a", secretKey: "bc" })
    );
  });

  test("does not leak the secret", () => {
    const hash = fingerprint({ accessKey: "pub", secretKey: "TOPSECRET" });
    assert.doesNotMatch(hash, /TOPSECRET/);
    assert.match(hash, /^[0-9a-f]{64}$/);
  });

  test("fingerprints a Login with Repliz token apart from any key pair", () => {
    const token = fingerprint({ accessToken: "rplz_at_1" });
    assert.equal(token, fingerprint({ accessToken: "rplz_at_1" }));
    assert.notEqual(token, fingerprint({ accessToken: "rplz_at_2" }));
    assert.notEqual(token, fingerprint({ accessKey: "token", secretKey: "rplz_at_1" }));
    assert.doesNotMatch(token, /rplz_at_1/);
  });
});

describe("AuthCache", () => {
  test("remembers a verified pair and forgets it after the window", () => {
    process.env.REPLIZ_AUTH_CACHE_MINUTES = "5";
    const cache = new AuthCache();
    const t0 = 1_000_000;
    cache.add("abc", t0);
    assert.equal(cache.has("abc", t0 + 60_000), true);
    assert.equal(cache.has("abc", t0 + 5 * 60_000), false, "expires exactly at the boundary");
  });

  test("can hold entries for its own window, as the rejected-keys cache does", () => {
    process.env.REPLIZ_AUTH_CACHE_MINUTES = "5";
    const rejected = new AuthCache(() => 60_000);
    rejected.add("bad", 0);
    assert.equal(rejected.has("bad", 59_999), true);
    assert.equal(rejected.has("bad", 60_000), false, "ignores REPLIZ_AUTH_CACHE_MINUTES");
  });

  test("never claims to know an unseen pair", () => {
    assert.equal(new AuthCache().has("never-added"), false);
  });

  test("sweep releases expired entries", () => {
    process.env.REPLIZ_AUTH_CACHE_MINUTES = "1";
    const cache = new AuthCache();
    cache.add("a", 0);
    cache.add("b", 0);
    assert.equal(cache.size, 2);
    cache.sweep(60_001);
    assert.equal(cache.size, 0);
  });
});

describe("RateLimiter", () => {
  test("allows up to the limit at once, then refuses", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "3";
    const limiter = new RateLimiter();
    const t0 = 500_000;
    assert.equal(limiter.take("ip", t0), true);
    assert.equal(limiter.take("ip", t0), true);
    assert.equal(limiter.take("ip", t0), true);
    assert.equal(limiter.take("ip", t0), false, "fourth call at once");
  });

  test("earns a request back every 60 / limit seconds, not after a whole minute", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "3";
    const limiter = new RateLimiter();
    for (let i = 0; i < 3; i += 1) limiter.take("ip", 0);
    assert.equal(limiter.take("ip", 19_999), false);
    assert.equal(limiter.take("ip", 20_000), true, "one token back after 20 s");
    assert.equal(limiter.take("ip", 20_000), false, "and only one");
  });

  test("a refused request costs nothing, so refusals do not push the next token back", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "3";
    const limiter = new RateLimiter();
    for (let i = 0; i < 3; i += 1) limiter.take("ip", 0);
    for (const t of [5_000, 10_000, 15_000]) assert.equal(limiter.take("ip", t), false);
    assert.equal(limiter.take("ip", 20_000), true);
  });

  test("after a burst at the default, the next request waits under a second", () => {
    // The case that prompted the token bucket: an agent ran a burst of reads,
    // and the write after them was refused for the rest of the minute.
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "120";
    const limiter = new RateLimiter();
    for (let i = 0; i < 120; i += 1) assert.equal(limiter.take("user", 0), true);
    assert.equal(limiter.take("user", 0), false);
    assert.equal(limiter.retryAfterSeconds("user", 0), 1);
    assert.equal(limiter.take("user", 500), true);
  });

  test("holds a caller sending nonstop to the limit a minute", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "60";
    const limiter = new RateLimiter();
    let served = 0;
    // Ten requests a second for ten minutes.
    for (let t = 0; t < 600_000; t += 100) if (limiter.take("script", t)) served += 1;
    // The full bucket it started with, then one a second.
    assert.ok(served >= 659 && served <= 660, `served ${served}`);
  });

  test("retryAfterSeconds is 0 while a request would pass, else whole seconds to the next token", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "3";
    const limiter = new RateLimiter();
    assert.equal(limiter.retryAfterSeconds("never-seen", 0), 0);
    limiter.take("ip", 0);
    assert.equal(limiter.retryAfterSeconds("ip", 0), 0, "two tokens left");
    limiter.take("ip", 0);
    limiter.take("ip", 0);
    assert.equal(limiter.retryAfterSeconds("ip", 0), 20);
    assert.equal(limiter.retryAfterSeconds("ip", 10_500), 10, "rounded up");
    assert.equal(limiter.retryAfterSeconds("ip", 20_000), 0);
  });

  test("counts each key separately", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "1";
    const limiter = new RateLimiter();
    assert.equal(limiter.take("a", 0), true);
    assert.equal(limiter.take("b", 0), true, "b must not inherit a's budget");
    assert.equal(limiter.take("a", 0), false);
  });

  test("sweep releases a bucket once it has filled again, and keeps one still filling", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "2";
    const limiter = new RateLimiter();
    limiter.take("a", 0);
    assert.equal(limiter.size, 1);
    limiter.sweep(29_999);
    assert.equal(limiter.size, 1, "still a token short");
    limiter.sweep(30_000);
    assert.equal(limiter.size, 0);
    assert.equal(limiter.take("a", 30_000), true);
    assert.equal(limiter.take("a", 30_000), true, "a swept key starts from a full bucket");
  });
});

describe("RefusalLog", () => {
  test("reports the first refusal at once, then at most once a minute with the count since", () => {
    const log = new RefusalLog();
    assert.equal(log.count("u", "user u", 0), 1);
    assert.equal(log.count("u", "user u", 10_000), 0);
    assert.equal(log.count("u", "user u", 59_999), 0);
    assert.equal(log.count("u", "user u", 60_000), 3, "two held back plus this one");
    assert.equal(log.count("u", "user u", 60_001), 0);
  });

  test("sweep hands back what is still unreported once the minute has passed", () => {
    const log = new RefusalLog();
    log.count("u", "user u", 0);
    log.count("u", "user u from a new address", 1_000);
    log.count("v", "user v", 0);
    assert.deepEqual(log.sweep(59_999), [], "nothing is due yet");
    assert.deepEqual(log.sweep(60_000), [{ label: "user u from a new address", refused: 1 }]);
    assert.equal(log.size, 0, "both keys are forgotten");
    assert.equal(log.count("u", "user u", 60_000), 1, "and a forgotten key is reported at once again");
  });

  test("counts each key separately", () => {
    const log = new RefusalLog();
    assert.equal(log.count("a", "a", 0), 1);
    assert.equal(log.count("b", "b", 0), 1, "b is reported even though a just was");
  });
});

describe("InFlightLimiter", () => {
  test("admits up to REPLIZ_MAX_CONCURRENT_REQUESTS, then refuses", () => {
    process.env.REPLIZ_MAX_CONCURRENT_REQUESTS = "2";
    const limiter = new InFlightLimiter();
    assert.ok(limiter.acquire());
    assert.ok(limiter.acquire());
    assert.equal(limiter.acquire(), null, "a third request while two are in flight");
    assert.equal(limiter.size, 2);
  });

  test("a released slot admits the next request", () => {
    const limiter = new InFlightLimiter(() => 1);
    const release = limiter.acquire()!;
    assert.equal(limiter.acquire(), null);
    release();
    assert.equal(limiter.size, 0);
    assert.ok(limiter.acquire());
  });

  test("releasing twice gives back only one slot", () => {
    // A response can both finish and be torn down; the count must not go
    // negative and quietly raise the cap.
    const limiter = new InFlightLimiter(() => 2);
    const first = limiter.acquire()!;
    limiter.acquire();
    first();
    first();
    assert.equal(limiter.size, 1);
    assert.ok(limiter.acquire());
    assert.equal(limiter.acquire(), null, "still capped at two");
  });

  test("a refused request holds no slot", () => {
    const limiter = new InFlightLimiter(() => 1);
    limiter.acquire();
    limiter.acquire();
    limiter.acquire();
    assert.equal(limiter.size, 1);
  });
});

describe("RateLimiter with its own limit", () => {
  test("ignores the server-wide setting", () => {
    process.env.REPLIZ_RATE_LIMIT_PER_MINUTE = "100";
    const limiter = new RateLimiter(() => 1);
    assert.equal(limiter.take("ip", 0), true);
    assert.equal(limiter.take("ip", 0), false);
  });
});
