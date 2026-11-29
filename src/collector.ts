/**
 * Telling eMe what this installation is doing.
 *
 * The extension owns collection — it holds the credential, it makes the
 * requests, and its checkbox is the only switch that stops conversations
 * arriving. eMe owns the data. Neither reaches into the other's half.
 *
 * So Disconnect is sent from here: eMe cannot know a browser has stopped
 * unless the browser says so, and a source that is quiet is
 * indistinguishable from one whose owner has had a slow week.
 *
 * See docs/chat-sources-in-the-inventory.md in the backend repo.
 */

import type { Settings } from "./settings.js";

/** What eMe already holds for a source, for deciding where to resume. */
export interface HeldState {
  objectCount: number;
  /**
   * The newest CONTENT time eMe holds — the last message of the most
   * recent conversation — or null when it holds nothing.
   *
   * Not when eMe last wrote a row. Those differ by the length of a
   * backfill, and resuming from the write time would conclude that nothing
   * on the provider is newer and stop collecting entirely.
   */
  newest: string | null;
}

/**
 * Ask eMe what it already has.
 *
 * Returns null when eMe cannot be reached or does not understand the
 * question — an older deployment, say. The caller falls back to its own
 * watermark, so a server that has not been updated does not stop a sync.
 */
export async function heldState(
  settings: Settings,
  sources: string[],
): Promise<Record<string, HeldState> | null> {
  if (sources.length === 0) return {};
  try {
    const response = await fetch(
      `${settings.baseUrl}/collector/state?sources=${encodeURIComponent(sources.join(","))}`,
      {
        headers: { Accept: "application/json", "X-API-Key": settings.apiKey },
        credentials: "omit",
      },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as {
      sources?: Record<string, { object_count?: number; newest?: string | null }>;
    };
    const out: Record<string, HeldState> = {};
    for (const [source, entry] of Object.entries(body?.sources ?? {})) {
      out[source] = {
        objectCount: typeof entry?.object_count === "number" ? entry.object_count : 0,
        newest: typeof entry?.newest === "string" ? entry.newest : null,
      };
    }
    return out;
  } catch {
    return null;
  }
}

export interface DisconnectResult {
  ok: boolean;
  /** How many conversations eMe kept. Disconnect deletes nothing. */
  retained: number;
  detail?: string;
}

/**
 * Tell eMe this installation has stopped collecting a source.
 *
 * Deletes nothing, and cannot: this key is scoped to adding conversations.
 * eMe keeps what was collected and asks the owner, in the client, whether
 * to keep or delete it — a decision that belongs to a person with a
 * session, not to a program with a long-lived credential.
 */
export async function disconnectSource(
  settings: Settings,
  source: string,
): Promise<DisconnectResult> {
  const response = await fetch(
    `${settings.baseUrl}/collector/sources/${encodeURIComponent(source)}`,
    {
      method: "DELETE",
      headers: { Accept: "application/json", "X-API-Key": settings.apiKey },
      credentials: "omit",
    },
  );

  if (response.status === 404) {
    // eMe has no record of this source, which is the ordinary state when
    // nothing was ever collected from it. Stopping locally is the whole of
    // what was being asked for.
    return { ok: true, retained: 0, detail: "eMe had nothing recorded for this source." };
  }
  if (!response.ok) {
    return {
      ok: false,
      retained: 0,
      detail: `eMe returned ${response.status}. Collection has stopped in this browser either way.`,
    };
  }

  const body = (await response.json()) as { object_count?: number };
  return { ok: true, retained: typeof body?.object_count === "number" ? body.object_count : 0 };
}
