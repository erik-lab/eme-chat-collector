/**
 * The sync loop, with a fake provider and a fake eMe.
 *
 * What is being checked here is mostly about failure: that a run which
 * cannot finish leaves a watermark it can resume from, and that a run which
 * fails says so.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { disablePacingForTests } from "../src/pace.js";
import { selectChanged, syncProvider, watermarkToStore } from "../src/sync.js";
import type { SyncReport } from "../src/sync.js";
import { shouldContinueSoon } from "../src/schedule.js";

// Real waits would make this suite take minutes. The pacing itself is
// tested by its own assertions, not by sitting through it.
disablePacingForTests();
import {
  ConversationEmpty,
  ConversationNotSettled,
  ProviderRequestError,
  ProviderShapeError,
} from "../src/types.js";
import type { Conversation, ConversationSummary, ProviderAdapter } from "../src/types.js";

const SETTINGS = { baseUrl: "https://eme.test", apiKey: "k", enabled: ["fake"] };

function summary(id: string, minute: number): ConversationSummary {
  const at = `2026-11-15T13:${String(minute).padStart(2, "0")}:00.000Z`;
  return { id, title: id, createdAt: at, updatedAt: at };
}

/** Newest first, as every provider's list endpoint returns. */
const LISTED = [summary("c3", 30), summary("c2", 20), summary("c1", 10)];

function fakeAdapter(overrides: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return {
    source: "fake",
    origin: "https://fake.test",
    listConversations: async () => LISTED,
    fetchConversation: async ({ id }: ConversationSummary): Promise<Conversation> => ({
      id,
      title: id,
      transcript: `User: ${id}`,
      startedAt: "2026-11-15T13:00:00.000Z",
      endedAt: "2026-11-15T13:00:00.000Z",
      messageCount: 1,
      model: null,
      url: `https://fake.test/${id}`,
    }),
    ...overrides,
  };
}

/** Records what reached the server, and can be told to refuse. */
function stubFetch(responder: (url: string, body: unknown) => Response) {
  const sent: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "null"));
    sent.push({ url: String(url), body });
    return responder(String(url), body);
  }) as typeof fetch;
  return sent;
}

const ok = () => new Response("{}", { status: 200 });
const noSleep = async () => {};

describe("selectChanged", () => {
  it("returns everything on a first run", () => {
    assert.equal(selectChanged(LISTED, undefined).length, 3);
  });

  it("stops at the watermark instead of walking all of history", () => {
    assert.deepEqual(
      selectChanged(LISTED, "2026-11-15T13:20:00.000Z").map((s) => s.id),
      ["c3"],
    );
  });

  it("returns nothing when nothing has changed", () => {
    assert.deepEqual(selectChanged(LISTED, "2026-11-15T13:30:00.000Z"), []);
  });
});

describe("syncProvider", () => {
  beforeEach(() => {
    globalThis.fetch = (async () => ok()) as typeof fetch;
  });

  it("sends every changed conversation to /ingest/upsert", async () => {
    const sent = stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, { sleep: noSleep });

    assert.equal(report.sent, 3);
    assert.deepEqual(
      sent.map((s) => s.url),
      Array(3).fill("https://eme.test/ingest/upsert"),
    );
  });

  it("sends oldest first, so an interrupted run can be resumed", async () => {
    // Newest first would advance the watermark past conversations it never
    // sent, and they would never be collected at all.
    const sent = stubFetch(ok);

    await syncProvider(fakeAdapter(), SETTINGS, { sleep: noSleep });

    assert.deepEqual(
      sent.map((s) => (s.body as { id: string }).id),
      ["c1", "c2", "c3"],
    );
  });

  it("sends the payload shape eMe expects", async () => {
    const sent = stubFetch(ok);

    await syncProvider(fakeAdapter(), SETTINGS, { sleep: noSleep });

    assert.deepEqual(sent[0]?.body, {
      id: "c1",
      source: "fake",
      object_type: "conversation",
      raw_json: {
        title: "c1",
        transcript: "User: c1",
        started_at: "2026-11-15T13:00:00.000Z",
        ended_at: "2026-11-15T13:00:00.000Z",
        message_count: 1,
        model: null,
        url: "https://fake.test/c1",
      },
    });
  });

  it("stops at the conversation eMe refused, leaving it to be retried", async () => {
    stubFetch((_url, body) =>
      (body as { id: string }).id === "c2"
        ? new Response("not valid", { status: 422 })
        : ok(),
    );

    const report = await syncProvider(fakeAdapter(), SETTINGS, { sleep: noSleep });

    assert.equal(report.sent, 1);
    assert.equal(report.watermark, "2026-11-15T13:10:00.000Z", "watermark stays behind c2");
    assert.match(report.errors[0] ?? "", /c2: eMe returned 422/);
  });

  it("reports the status and cause when eMe refuses, not just a failure", async () => {
    // A 401 from a stale key and a 422 from a payload the server disliked
    // are the same colour to a user staring at "sync failed".
    stubFetch(() => new Response("key is not valid", { status: 401 }));

    const report = await syncProvider(fakeAdapter(), SETTINGS, { sleep: noSleep });

    assert.match(report.errors[0] ?? "", /401/);
    assert.match(report.errors[0] ?? "", /mistyped or revoked/);
    assert.match(report.errors[0] ?? "", /key is not valid/, "the server's own words survive");
  });

  it("reports a provider that failed, rather than reporting no conversations", async () => {
    const adapter = fakeAdapter({
      fetchConversation: async () => {
        throw new Error("GET /load-responses returned 404");
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.sent, 0);
    assert.match(report.errors[0] ?? "", /404/);
  });

  it("skips a conversation still being generated without calling it a failure", async () => {
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async ({ id }: ConversationSummary) => {
        if (id === "c2") throw new ConversationNotSettled("fake", id);
        return {
          id,
          title: id,
          transcript: `User: ${id}`,
          startedAt: "2026-11-15T13:00:00.000Z",
          endedAt: "2026-11-15T13:00:00.000Z",
          messageCount: 1,
          model: null,
          url: `https://fake.test/${id}`,
        };
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.sent, 1);
    assert.equal(report.skipped, 1);
    assert.deepEqual(report.errors, [], "mid-chat is not an error");
    assert.equal(report.watermark, "2026-11-15T13:10:00.000Z", "watermark stays behind c2");
  });

  it("reports the turn count of everything it sent, largest first", async () => {
    // A diagnostic for a cap. Every provider might be returning the tail the
    // UI needs rather than the whole conversation, and the tell is several
    // conversations reporting the same round number.
    stubFetch(ok);
    const counts: Record<string, number> = { c1: 4, c2: 50, c3: 12 };
    const adapter = fakeAdapter({
      fetchConversation: async ({ id }: ConversationSummary) => ({
        id,
        title: id,
        transcript: `User: ${id}`,
        startedAt: "2026-11-15T13:00:00.000Z",
        endedAt: "2026-11-15T13:00:00.000Z",
        messageCount: counts[id] ?? 0,
        model: null,
        url: `https://fake.test/${id}`,
      }),
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.deepEqual(report.messageCounts, [50, 12, 4]);
  });

  it("counts only what was actually stored", async () => {
    // A conversation eMe refused is not in the index, so counting it would
    // make the diagnostic lie about what is there.
    stubFetch((_url, body) =>
      (body as { id: string }).id === "c2" ? new Response("no", { status: 422 }) : ok(),
    );

    const report = await syncProvider(fakeAdapter(), SETTINGS, { sleep: noSleep });

    assert.equal(report.messageCounts.length, 1);
  });

  it("steps over a conversation it cannot read and collects the rest", async () => {
    // The first real ChatGPT sync listed 761 conversations, hit a payload it
    // could not represent on the OLDEST one, and stored NOTHING. A single
    // record held an entire history hostage, and the report said sent: 0
    // with one error — accurate, and useless.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async ({ id }: ConversationSummary) => {
        if (id === "c1") throw new ProviderShapeError("fake", "cannot represent this");
        return {
          id,
          title: id,
          transcript: `User: ${id}`,
          startedAt: "2026-11-15T13:00:00.000Z",
          endedAt: "2026-11-15T13:00:00.000Z",
          messageCount: 1,
          model: null,
          url: `https://fake.test/${id}`,
        };
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.sent, 2, "the other conversations must still be collected");
    assert.equal(report.failed, 1);
    assert.match(report.errors[0] ?? "", /c1: .*cannot represent/);
    assert.equal(report.watermark, "2026-11-15T13:30:00.000Z", "the run still makes progress");
  });

  it("stops on a request failure instead of hammering the provider", async () => {
    // A bad status is the provider saying stop. Stepping over it and walking
    // the remaining seven hundred would be the wrong lesson learned from the
    // fix above.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async () => {
        throw new ProviderRequestError("fake", "GET /x returned 429");
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.sent, 0);
    assert.equal(report.failed, 0, "a transport failure is not a bad record");
    assert.equal(report.errors.length, 1, "it stopped rather than trying all three");
  });

  it("stops once failures look systematic rather than unlucky", async () => {
    // Several in a row is a changed payload shape, not bad luck. Walking the
    // whole account to produce the same error hundreds of times buries the
    // first and only useful one.
    const many = Array.from({ length: 20 }, (_, i) => summary(`x${i}`, i + 1));
    stubFetch(ok);
    const adapter = fakeAdapter({
      listConversations: async () => many,
      fetchConversation: async () => {
        throw new ProviderShapeError("fake", "shape changed");
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { maxConversations: 20, sleep: noSleep });

    assert.ok(report.failed < 20, `stopped early, not after all 20 (got ${report.failed})`);
    assert.match(report.errors.at(-1) ?? "", /systematic/);
  });

  it("caps the error list so one useful line is not buried", async () => {
    const many = Array.from({ length: 20 }, (_, i) => summary(`y${i}`, i + 1));
    stubFetch(ok);
    const adapter = fakeAdapter({
      listConversations: async () => many,
      fetchConversation: async () => {
        throw new ProviderShapeError("fake", "shape changed");
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { maxConversations: 20, sleep: noSleep });

    assert.ok(report.errors.length <= 11, `got ${report.errors.length}`);
  });

  it("a run of failures does not reset the systematic check", async () => {
    // One success in the middle means the next failures are, again, one bad
    // record each — the counter has to start over.
    const many = Array.from({ length: 6 }, (_, i) => summary(`z${i}`, i + 1));
    stubFetch(ok);
    let call = 0;
    const adapter = fakeAdapter({
      listConversations: async () => many,
      fetchConversation: async ({ id }: ConversationSummary) => {
        call += 1;
        if (call === 3) {
          return {
            id,
            title: id,
            transcript: "User: ok",
            startedAt: "2026-11-15T13:00:00.000Z",
            endedAt: "2026-11-15T13:00:00.000Z",
            messageCount: 1,
            model: null,
            url: "https://fake.test/ok",
          };
        }
        throw new ProviderShapeError("fake", "cannot represent");
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { maxConversations: 6, sleep: noSleep });

    assert.equal(report.sent, 1);
    assert.equal(report.failed, 5, "six attempted, one stored, none cut short");
  });

  it("caps a run and says it was capped", async () => {
    stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      maxConversations: 2,
      sleep: noSleep,
    });

    assert.equal(report.sent, 2);
    assert.equal(report.truncated, true);
    assert.equal(report.watermark, "2026-11-15T13:20:00.000Z");
  });

  it("does not report a complete run as capped", async () => {
    stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, { sleep: noSleep });

    assert.equal(report.truncated, false);
  });

  it("reports work left over when a run stops early on an error", async () => {
    // A Grok sync sent 6 of 17 and stopped on a 503, and reported
    // truncated: false — because 17 was under the cap. The flag was
    // answering "was the batch bigger than the cap" when the question is
    // "is there more to do", and the two differ exactly when a run is cut
    // short, which is when the answer matters.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async (summary: ConversationSummary) => {
        if (summary.id === "c2") throw new ProviderRequestError("fake", "503");
        return {
          id: summary.id,
          title: summary.id,
          transcript: "User: hi",
          startedAt: "2026-11-15T13:00:00.000Z",
          endedAt: "2026-11-15T13:00:00.000Z",
          messageCount: 1,
          model: null,
          url: "https://fake.test/x",
        };
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.sent, 1);
    assert.equal(report.truncated, true, "two of three conversations were never attempted");
  });

  it("does not report work left over when everything was accounted for", async () => {
    // An empty conversation is accounted for: there is nothing more to do
    // with it, so a run that stepped over one is still complete.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async (summary: ConversationSummary) => {
        if (summary.id === "c2") throw new ConversationEmpty("fake", summary.id);
        return {
          id: summary.id,
          title: summary.id,
          transcript: "User: hi",
          startedAt: "2026-11-15T13:00:00.000Z",
          endedAt: "2026-11-15T13:00:00.000Z",
          messageCount: 1,
          model: null,
          url: "https://fake.test/x",
        };
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.empty, 1);
    assert.equal(report.truncated, false);
  });

  it("paces the per-conversation fetches", async () => {
    stubFetch(ok);
    const pauses: number[] = [];

    await syncProvider(fakeAdapter(), SETTINGS, {
      delayMs: 1_500,
      sleep: async (ms) => void pauses.push(ms),
    });

    // Between fetches, not before the first: three conversations, two pauses.
    assert.deepEqual(pauses, [1_500, 1_500]);
  });

  it("makes no request at all when nothing has changed", async () => {
    const sent = stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      since: "2026-11-15T13:30:00.000Z",
      sleep: noSleep,
    });

    assert.equal(report.changed, 0);
    assert.equal(sent.length, 0);
    assert.equal(report.watermark, "2026-11-15T13:30:00.000Z");
  });
});

describe("empty conversations", () => {
  it("counts an unused chat instead of calling it an error", async () => {
    // Every provider creates a conversation record the moment a new chat is
    // opened. A first sync of a real account finds a dozen, and a dozen
    // error lines for a dozen non-problems is how an error list stops being
    // read — which matters, because that list is where the real failures go.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async ({ id }: ConversationSummary) => {
        if (id === "c2") throw new ConversationEmpty("fake", id);
        return {
          id,
          title: id,
          transcript: `User: ${id}`,
          startedAt: "2026-11-15T13:00:00.000Z",
          endedAt: "2026-11-15T13:00:00.000Z",
          messageCount: 1,
          model: null,
          url: `https://fake.test/${id}`,
        };
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.empty, 1);
    assert.equal(report.sent, 2);
    assert.deepEqual(report.errors, [], "an unused chat is not a failure");
    assert.equal(report.failed, 0);
  });

  it("moves past an empty conversation for good", async () => {
    // There is nothing to collect, ever. Leaving the watermark behind it
    // would mean re-fetching it on every sync, forever.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async () => {
        throw new ConversationEmpty("fake", "x");
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.empty, 3);
    assert.equal(report.watermark, "2026-11-15T13:30:00.000Z");
  });

  it("does not let empties mask a systematic failure", async () => {
    // An empty neither counts as a failure nor clears the counter: five bad
    // payloads are still five bad payloads with unused chats in between.
    const many = Array.from({ length: 12 }, (_, i) => summary(`q${i}`, i + 1));
    stubFetch(ok);
    let n = 0;
    const adapter = fakeAdapter({
      listConversations: async () => many,
      fetchConversation: async ({ id }: ConversationSummary) => {
        n += 1;
        throw n % 2 === 0
          ? new ConversationEmpty("fake", id)
          : new ProviderShapeError("fake", "shape changed");
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { maxConversations: 12, sleep: noSleep });

    assert.match(report.errors.at(-1) ?? "", /systematic/);
  });
});

describe("being rate-limited", () => {
  it("records how long to leave the provider alone", async () => {
    // A 429 is not an error to retry on the next tick. It is the provider
    // saying stop, and the next thing after being told is being made to —
    // another collector's user had their ChatGPT account blocked this way.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async () => {
        throw new ProviderRequestError("fake", "returned 429", 429);
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.cooldownMs, 60 * 60 * 1000);
  });

  it("waits exactly as long as the provider asked", async () => {
    // Guessing shorter than a provider's own number is how a client earns
    // a harder limit than the one it just hit.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async () => {
        throw new ProviderRequestError("fake", "returned 429", 429, 90_000);
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.cooldownMs, 90_000);
  });

  it("does not put a provider in cooldown for an ordinary failure", async () => {
    // A 503 is the server being briefly unwell, not a rate limit. Sitting
    // out an hour for one would stall a backfill over a blip.
    stubFetch(ok);
    const adapter = fakeAdapter({
      fetchConversation: async () => {
        throw new ProviderRequestError("fake", "returned 503", 503);
      },
    });

    const report = await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(report.cooldownMs, undefined);
  });

  it("stops the run rather than carrying on through a rate limit", async () => {
    stubFetch(ok);
    let attempts = 0;
    const adapter = fakeAdapter({
      fetchConversation: async () => {
        attempts += 1;
        throw new ProviderRequestError("fake", "returned 429", 429);
      },
    });

    await syncProvider(adapter, SETTINGS, { sleep: noSleep });

    assert.equal(attempts, 1, "it asked once more and then stopped");
  });
});

describe("a source switched off mid-run", () => {
  it("stops sending the moment it is no longer wanted", async () => {
    // The bug Erik hit from the other end. The loop pauses five seconds
    // between conversations and held its own settings, so Disconnect did
    // not stop a run already going — up to a couple of minutes of sends
    // kept arriving at eMe afterwards, and an arrival used to clear the
    // disconnect, so the source switched itself back on.
    const sent = stubFetch(ok);
    let wanted = true;

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      maxConversations: 10,
      delayMs: 0,
      stillWanted: async () => {
        // Still on for the first conversation, off from then on.
        const answer = wanted;
        wanted = false;
        return answer;
      },
    });

    assert.equal(report.sent, 1, "one conversation was in flight; the rest must not be sent");
    assert.equal(sent.length, 1);
    assert.equal(report.stoppedBecauseDisconnected, true);
  });

  it("says so in the report rather than looking like a cap", async () => {
    // Without a line, a run that stopped for this reason is
    // indistinguishable from one that hit its ceiling.
    stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      delayMs: 0,
      stillWanted: async () => false,
    });

    assert.equal(report.sent, 0);
    assert.match(report.errors.join("\n"), /switched off while the sync was running/);
  });

  it("does not schedule itself to come straight back", async () => {
    // shouldContinueSoon requires a clean run. A stop that scheduled a
    // one-minute continuation would fight the user's Disconnect in a loop.
    stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      delayMs: 0,
      stillWanted: async () => false,
    });

    assert.equal(shouldContinueSoon([report]), false);
  });

  it("keeps the watermark for what it did send", async () => {
    // Whatever arrived before the stop is in eMe. Dropping the watermark
    // would re-send it on reconnect; advancing it past what was never sent
    // would lose the rest.
    stubFetch(ok);
    let first = true;

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      maxConversations: 10,
      delayMs: 0,
      stillWanted: async () => {
        const answer = first;
        first = false;
        return answer;
      },
    });

    // The batch is oldest-first, so c1 is the one that got through.
    assert.equal(report.watermark, "2026-11-15T13:10:00.000Z");
  });

  it("runs normally when nothing asks it to stop", async () => {
    // The check is optional: every existing caller passes no predicate.
    const sent = stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, { delayMs: 0 });

    assert.equal(report.sent, 3);
    assert.equal(sent.length, 3);
    assert.equal(report.stoppedBecauseDisconnected, undefined);
  });
});

describe("the provider's own count", () => {
  it("is reported on a full sweep, where the list length IS the total", async () => {
    stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, { delayMs: 0 });

    assert.equal(report.providerTotal, 3);
  });

  it("is not reported on an incremental run", async () => {
    // An incremental list stops paging early by design, so its length is
    // not a total. Reporting it would show "7 of 7" during a backfill of
    // 764 — worse than showing no total at all.
    stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      since: "2026-11-15T13:15:00.000Z",
      delayMs: 0,
    });

    assert.equal(report.providerTotal, undefined);
    // c3 at 13:30 and c2 at 13:20 are both past the watermark.
    assert.equal(report.changed, 2, "the run did work; it just cannot claim a total");
  });

  it("counts everything listed, not what the run got through", async () => {
    // It is the PROVIDER's count. A capped run that sent two of three is
    // "2 of 3", which is the whole point.
    stubFetch(ok);

    const report = await syncProvider(fakeAdapter(), SETTINGS, {
      maxConversations: 2,
      delayMs: 0,
    });

    assert.equal(report.sent, 2);
    assert.equal(report.providerTotal, 3);
  });
});

describe("watermarkToStore", () => {
  const report = (over: Partial<SyncReport> = {}): SyncReport => ({
    source: "fake",
    listed: 3,
    changed: 3,
    sent: 3,
    failed: 0,
    empty: 0,
    messageCounts: [],
    skipped: 0,
    errors: [],
    watermark: "2026-11-15T13:30:00.000Z",
    truncated: false,
    ...over,
  });

  it("stores the mark a run reached", () => {
    assert.equal(watermarkToStore(report(), undefined), "2026-11-15T13:30:00.000Z");
  });

  it("stores nothing when the mark has not moved", () => {
    assert.equal(watermarkToStore(report(), "2026-11-15T13:30:00.000Z"), undefined);
  });

  it("stores nothing when a run was switched off part way through", () => {
    // Disconnect clears the watermark BEFORE it tells eMe, so a run already
    // in flight would otherwise finish and write one straight back — and
    // the stale mark would survive the disconnect.
    //
    // Harmless if the owner keeps their conversations. Unrecoverable if
    // they delete them: the next sync reads the stale mark, concludes
    // nothing older is missing, and the history is never re-collected.
    const stopped = report({ stoppedBecauseDisconnected: true });

    assert.equal(watermarkToStore(stopped, undefined), undefined);
  });

  it("stores nothing when a run reached no mark at all", () => {
    assert.equal(watermarkToStore(report({ watermark: undefined }), "x"), undefined);
  });
});
