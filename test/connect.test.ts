/**
 * Connecting without anyone handling a secret.
 *
 * Mostly about the two places this can go wrong: the address the consent
 * page is opened at, and what is trusted in the answer it sends back.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ConnectError, buildConnectUrl, parseConnectResult } from "../src/connect.js";

const REDIRECT = "https://abcdefghijklmnop.chromiumapp.org/connect";
const EXT_ID = "abcdefghijklmnop";

describe("buildConnectUrl", () => {
  it("appends to the base path, not to the origin", () => {
    // An eMe client is usually served under a prefix. Resolving an absolute
    // "/connect-extension" against it reaches a different application, or
    // a 404 — and the user would be told their eMe does not support this.
    const url = buildConnectUrl("https://example.com/v2/", REDIRECT, EXT_ID);

    assert.ok(url.startsWith("https://example.com/v2/connect-extension?"), url);
  });

  it("copes with a base given without a trailing slash", () => {
    const url = buildConnectUrl("https://example.com/v2", REDIRECT, EXT_ID);

    assert.ok(url.startsWith("https://example.com/v2/connect-extension?"), url);
  });

  it("handles an eMe at the root", () => {
    const url = buildConnectUrl("https://eme.example.com", REDIRECT, EXT_ID);

    assert.ok(url.startsWith("https://eme.example.com/connect-extension?"), url);
  });

  it("passes the redirect and the installation's id", () => {
    const params = new URL(buildConnectUrl("https://example.com/", REDIRECT, EXT_ID)).searchParams;

    assert.equal(params.get("redirect_uri"), REDIRECT);
    // So the page can label the key for this installation and revoke the
    // one it issued last time, rather than leaving a trail of live keys.
    assert.equal(params.get("extension_id"), EXT_ID);
  });

  it("refuses plain http", () => {
    // A key would cross the network in clear text.
    assert.throws(() => buildConnectUrl("http://example.com/", REDIRECT, EXT_ID), ConnectError);
  });

  it("allows localhost for development", () => {
    assert.doesNotThrow(() => buildConnectUrl("http://localhost:5174/v2/", REDIRECT, EXT_ID));
  });

  it("says plainly when the address is not a URL", () => {
    assert.throws(() => buildConnectUrl("my eme", REDIRECT, EXT_ID), {
      message: /not a URL/,
    });
  });
});

describe("parseConnectResult", () => {
  const client = "https://example.com/v2/";
  const ok = `${REDIRECT}#key=eme_abc123&api_url=${encodeURIComponent("https://example.com/v2/api")}`;

  it("reads the key and the API address", () => {
    assert.deepEqual(parseConnectResult(ok, client), {
      key: "eme_abc123",
      apiUrl: "https://example.com/v2/api",
    });
  });

  it("takes them from the fragment, not the query", () => {
    // A fragment is never sent to a server, so the key does not turn up in
    // an access log on the way past.
    const inQuery = `${REDIRECT}?key=eme_abc123&api_url=https%3A%2F%2Fexample.com%2Fv2%2Fapi`;

    assert.throws(() => parseConnectResult(inQuery, client), /did not send a key/);
  });

  it("refuses an API on a different origin than the one the user named", () => {
    // The attack this exists for: a page at an address somebody was talked
    // into pasting returns a key of its own alongside an API URL it
    // controls, and every conversation collected afterwards is posted
    // there. The user vouched for one origin; this holds the answer to it.
    const elsewhere = `${REDIRECT}#key=eme_abc123&api_url=${encodeURIComponent("https://evil.example.net/api")}`;

    assert.throws(() => parseConnectResult(elsewhere, client), {
      name: "ConnectError",
      message: /different server/,
    });
  });

  it("names both origins when it refuses, and says nothing was saved", () => {
    const elsewhere = `${REDIRECT}#key=k&api_url=${encodeURIComponent("https://evil.example.net/api")}`;

    const message = (() => {
      try {
        parseConnectResult(elsewhere, client);
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    })();

    assert.match(message, /evil\.example\.net/);
    assert.match(message, /example\.com/);
    assert.match(message, /Nothing has been saved/);
  });

  it("allows the API under a different path on the same origin", () => {
    // The usual arrangement: the client at /v2/ and the API at /v2/api.
    const result = parseConnectResult(ok, "https://example.com/v2/");

    assert.equal(result.apiUrl, "https://example.com/v2/api");
  });

  it("trims a trailing slash, so the stored base matches what the sync builds", () => {
    const trailing = `${REDIRECT}#key=k&api_url=${encodeURIComponent("https://example.com/v2/api/")}`;

    assert.equal(parseConnectResult(trailing, client).apiUrl, "https://example.com/v2/api");
  });

  it("reports a declined connection as declined, not as a failure", () => {
    assert.throws(() => parseConnectResult(`${REDIRECT}#error=access_denied`, client), {
      message: /declined/,
    });
  });

  it("passes through another refusal from eMe", () => {
    assert.throws(() => parseConnectResult(`${REDIRECT}#error=not_signed_in`, client), {
      message: /not_signed_in/,
    });
  });

  it("says what is missing when the answer is incomplete", () => {
    assert.throws(() => parseConnectResult(`${REDIRECT}#api_url=https://example.com`, client), {
      message: /did not send a key/,
    });
    assert.throws(() => parseConnectResult(`${REDIRECT}#key=k`, client), {
      message: /where its API is/,
    });
  });
});
