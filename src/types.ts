/**
 * The shapes every provider is reduced to.
 *
 * Each chat provider returns something different — ChatGPT a `mapping{}` node
 * graph, Claude a `chat_messages[]` array, Grok a `responses[]` array — and
 * every one of them is a TREE, because editing a message or regenerating a
 * reply branches the thread. An adapter's job is to turn its provider into
 * these three types and nothing else.
 *
 * See docs/chat-collection-design.md in the eMeV2 repo for how each provider
 * was mapped and why.
 */

/** One turn, after the provider's own envelope has been stripped away. */
export interface Message {
  /** The provider's id for this message. Used to walk the tree, not stored. */
  id: string;
  /** Null for the root. */
  parentId: string | null;
  role: "user" | "assistant";
  /** Human-visible text only. Model reasoning is dropped; see extract(). */
  text: string;
  /** ISO 8601. */
  createdAt: string;
}

/**
 * The project or folder a conversation belongs to.
 *
 * `name` is a snapshot taken when the conversation was collected, because
 * that is all a provider gives at the time. A rename is picked up when the
 * conversation next changes; the id is what stays stable, which is why both
 * are kept rather than the readable one alone.
 */
export interface ProjectRef {
  id: string;
  name: string | null;
}

/** A conversation as it appears in a provider's list endpoint. */
export interface ConversationSummary {
  id: string;
  title: string;
  /** ISO 8601. The change watermark — a sync compares against this. */
  updatedAt: string;
  createdAt: string;
  /**
   * Set when the list says so. Claude puts `project: {name, uuid}` on the
   * list row and NOT on the conversation itself, which is why the summary
   * travels with the fetch.
   */
  project?: ProjectRef;
}

/** What gets sent to eMe. Mirrors the payload in the design doc. */
export interface Conversation {
  id: string;
  title: string;
  transcript: string;
  startedAt: string;
  endedAt: string;
  messageCount: number;
  model: string | null;
  url: string;
  /** Absent for a conversation that belongs to no project. */
  project?: ProjectRef;
}

/**
 * Everything provider-specific, behind one interface.
 *
 * Adding an engine is implementing this — no change to the sync loop, the
 * eMe client, or the backend, which only ever sees a new `source` string.
 */
export interface ProviderAdapter {
  /** eMe's `source` for this engine. One per engine, deliberately. */
  readonly source: string;

  /** Hosts this adapter talks to, for the manifest and for sanity checks. */
  readonly origin: string;

  /**
   * Every conversation the account has, newest first where the provider
   * offers an order.
   *
   * Providers differ on paging: ChatGPT takes limit/offset and orders by
   * update time, Grok ignores both and returns everything. That difference
   * lives in here.
   *
   * `since` is the sync watermark, and is a HINT, not a filter. A provider
   * that returns newest-first may stop paging once it is past it, which is
   * what keeps an incremental sync on a large account to one request instead
   * of twenty. A provider that cannot order, or returns everything anyway,
   * ignores it. Either way the caller filters again, so returning too much
   * is correct and returning too little is not.
   */
  listConversations(since?: string): Promise<ConversationSummary[]>;

  /**
   * The full thread for one conversation, already flattened to the active
   * branch.
   *
   * Takes the SUMMARY rather than an id, because the list row carries things
   * the conversation endpoint does not — Claude's project is on the row and
   * nowhere else. Passing an id meant Grok re-fetched the entire
   * conversation list inside every single fetch just to recover the row it
   * had already been handed.
   */
  fetchConversation(summary: ConversationSummary): Promise<Conversation>;
}

/**
 * Thrown when a conversation is still being generated.
 *
 * Not an error: the user is mid-chat. Storing it now would persist half an
 * answer and then never revisit it, because the watermark would have moved
 * past it. The sync leaves it for the next run instead.
 */
export class ConversationNotSettled extends Error {
  constructor(provider: string, id: string) {
    super(`${provider}: conversation ${id} is still generating`);
    this.name = "ConversationNotSettled";
  }
}

/**
 * Thrown when a conversation has nothing in it.
 *
 * Not a failure. Every provider creates a conversation record the moment a
 * new chat is opened, so an account accumulates ones that were never used.
 * There is nothing to collect and nothing wrong.
 *
 * Distinct from a shape error on purpose. "No records at all" is an empty
 * chat; "records present, none readable" is a parser or request problem
 * worth hearing about — Claude's whole content disappears without
 * `rendering_mode=messages`, and that must not be filed under the same
 * heading as an unused chat.
 */
export class ConversationEmpty extends Error {
  constructor(provider: string, id: string) {
    super(`${provider}: conversation ${id} has no messages`);
    this.name = "ConversationEmpty";
  }
}

/**
 * Thrown when a REQUEST fails — a bad status, a refused connection.
 *
 * Distinct from a shape error because the two deserve opposite responses. A
 * conversation whose payload we cannot read is one bad record, and the other
 * seven hundred should still be collected. A 429 or a 500 is the provider
 * telling us to stop, and walking the rest of the list would be hammering it.
 */
export class ProviderRequestError extends Error {
  /** The HTTP status, so a 429 can be told from a 500. */
  readonly status: number;
  /**
   * How long the provider asked us to wait, from `Retry-After`.
   *
   * Undefined when it did not say. A provider that names a number has told
   * us exactly what it wants; ignoring that and guessing is how a client
   * earns a harder limit than the one it just hit.
   */
  readonly retryAfterMs: number | undefined;

  constructor(provider: string, detail: string, status = 0, retryAfterMs?: number) {
    super(`${provider}: ${detail}`);
    this.name = "ProviderRequestError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * `Retry-After` as milliseconds, or undefined.
 *
 * The header is either a number of seconds or an HTTP date, and both are
 * seen in the wild.
 */
export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  if (Number.isNaN(at)) return undefined;
  return Math.max(at - Date.now(), 0);
}

/** Thrown when a provider answers in a shape we do not recognise. */
export class ProviderShapeError extends Error {
  constructor(provider: string, detail: string) {
    super(`${provider}: ${detail}`);
    this.name = "ProviderShapeError";
  }
}
