/**
 * Telling eMe what this installation is doing.
 *
 * The extension owns collection; eMe owns the data. Disconnect is sent
 * from here because eMe cannot know a browser has stopped unless the
 * browser says so — a quiet source is otherwise indistinguishable from an
 * owner having a slow week.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { confirmCollecting, disconnectSource, heldState } from "../src/collector.js";

const SETTINGS = { baseUrl: "https://eme.test/v2/api", apiKey: "secret", enabled: [] };

function stub(responder: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return responder(String(url), init ?? {});
  }) as typeof fetch;
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("heldState", () => {
  it("asks eMe what it already holds", async () => {
    const calls = stub(() => json({ sources: { chatgpt: { object_count: 764, newest: "2026-11-01T00:00:00Z" } } }));

    const held = await heldState(SETTINGS, ["chatgpt"]);

    assert.deepEqual(held?.chatgpt, { objectCount: 764, newest: "2026-11-01T00:00:00Z" });
    assert.match(calls[0]?.url ?? "", /\/collector\/state\?sources=chatgpt$/);
  });

  it("authenticates with the ingest key, and sends no cookies", async () => {
    const calls = stub(() => json({ sources: {} }));

    await heldState(SETTINGS, ["chatgpt"]);

    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers["X-API-Key"], "secret");
    assert.equal(calls[0]?.init.credentials, "omit");
  });

  it("reports nothing held as null, which means collect everything", async () => {
    stub(() => json({ sources: { grok: { object_count: 0, newest: null } } }));

    const held = await heldState(SETTINGS, ["grok"]);

    assert.equal(held?.grok?.newest, null);
  });

  it("gives up rather than failing when eMe cannot answer", async () => {
    // An older deployment without the endpoint, or an unreachable one. The
    // caller falls back to its own watermark: a server that has not been
    // updated must not stop a sync.
    stub(() => new Response("nope", { status: 404 }));

    assert.equal(await heldState(SETTINGS, ["chatgpt"]), null);
  });

  it("gives up rather than failing when the request throws", async () => {
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;

    assert.equal(await heldState(SETTINGS, ["chatgpt"]), null);
  });

  it("asks nothing when there is nothing to ask about", async () => {
    const calls = stub(() => json({ sources: {} }));

    assert.deepEqual(await heldState(SETTINGS, []), {});
    assert.equal(calls.length, 0);
  });
});

describe("disconnectSource", () => {
  it("tells eMe, and reports what was kept", async () => {
    const calls = stub(() => json({ source: "chatgpt", state: "disconnected", object_count: 764 }));

    const result = await disconnectSource(SETTINGS, "chatgpt");

    assert.deepEqual(result, { ok: true, retained: 764 });
    assert.equal(calls[0]?.init.method, "DELETE");
    assert.match(calls[0]?.url ?? "", /\/collector\/sources\/chatgpt$/);
  });

  it("treats a source eMe never knew about as already stopped", async () => {
    // The ordinary state when nothing was ever collected from it. Stopping
    // locally is the whole of what was being asked for.
    stub(() => new Response("", { status: 404 }));

    const result = await disconnectSource(SETTINGS, "grok");

    assert.equal(result.ok, true);
    assert.equal(result.retained, 0);
  });

  it("says collection stopped here even when eMe could not be told", async () => {
    // The browser has stopped regardless, and saying only "failed" would
    // suggest it had not.
    stub(() => new Response("boom", { status: 500 }));

    const result = await disconnectSource(SETTINGS, "chatgpt");

    assert.equal(result.ok, false);
    assert.match(result.detail ?? "", /stopped in this browser/);
  });

  it("deletes nothing — it asks eMe to stop, not to forget", async () => {
    const calls = stub(() => json({ object_count: 764 }));

    await disconnectSource(SETTINGS, "chatgpt");

    // One request, to the collector source, and no object deletion
    // anywhere: this key can only add conversations.
    assert.equal(calls.length, 1);
    assert.ok(!calls[0]!.url.includes("/objects"));
  });
});

describe("confirmCollecting", () => {
  it("tells eMe this installation is collecting a source", async () => {
    const calls = stub(() => json({ source: "grok", state: "collecting" }));

    const ok = await confirmCollecting(SETTINGS, "grok");

    assert.equal(ok, true);
    assert.equal(calls[0]?.init.method, "PUT");
    assert.match(calls[0]?.url ?? "", /\/collector\/sources\/grok$/);
  });

  it("omits the total when it has none, so eMe keeps the one it has", async () => {
    // Called at sync START, before anything has been listed. If the
    // announcement wiped the total, "7 of 764" would collapse to "7" on
    // every single sync.
    const calls = stub(() => json({}));

    await confirmCollecting(SETTINGS, "grok");

    assert.equal(calls[0]?.init.body, "{}");
  });

  it("sends a total when it has one", async () => {
    const calls = stub(() => json({}));

    await confirmCollecting(SETTINGS, "grok", 17);

    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { expected_total: 17 });
  });

  it("sends an explicit null to retract a total", async () => {
    // Distinct from omitting it. A provider that has stopped giving a total
    // must be able to take the old number back, or the client compares a
    // live count against a figure from last month for ever.
    const calls = stub(() => json({}));

    await confirmCollecting(SETTINGS, "grok", null);

    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { expected_total: null });
    assert.notEqual(calls[0]?.init.body, "{}");
  });

  it("authenticates with the ingest key, and sends no cookies", async () => {
    const calls = stub(() => json({}));

    await confirmCollecting(SETTINGS, "grok");

    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers["X-API-Key"], "secret");
    assert.equal(calls[0]?.init.credentials, "omit");
  });

  it("reports failure rather than throwing, so an older eMe cannot stop a sync", async () => {
    // A deployment without this endpoint answers 404 or 405. The
    // announcement is how the inventory reads correctly — not a
    // precondition for collecting anything.
    stub(() => new Response("", { status: 404 }));

    assert.equal(await confirmCollecting(SETTINGS, "grok"), false);
  });

  it("survives an unreachable eMe", async () => {
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;

    assert.equal(await confirmCollecting(SETTINGS, "grok"), false);
  });
});
