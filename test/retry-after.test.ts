/**
 * `Retry-After`, which providers send and clients ignore.
 *
 * It arrives in two forms and both are seen in the wild: a number of
 * seconds, or an HTTP date. A provider that names a number has said exactly
 * what it wants, and guessing shorter is how a client earns a harder limit
 * than the one it just hit.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { retryAfterMs } from "../src/types.js";

describe("retryAfterMs", () => {
  it("reads a number of seconds", () => {
    assert.equal(retryAfterMs("120"), 120_000);
  });

  it("reads an HTTP date", () => {
    const at = new Date(Date.now() + 60_000).toUTCString();

    const ms = retryAfterMs(at) ?? 0;

    assert.ok(ms > 50_000 && ms <= 61_000, `${ms}ms`);
  });

  it("never reports a negative wait for a date already past", () => {
    assert.equal(retryAfterMs(new Date(Date.now() - 60_000).toUTCString()), 0);
  });

  it("reports nothing when the header is absent or unreadable", () => {
    assert.equal(retryAfterMs(null), undefined);
    assert.equal(retryAfterMs(""), undefined);
    assert.equal(retryAfterMs("soon"), undefined);
  });

  it("accepts zero, which means the provider is ready now", () => {
    assert.equal(retryAfterMs("0"), 0);
  });
});
