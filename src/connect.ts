/**
 * Connecting without anyone handling a secret.
 *
 * The user presses Connect, approves on a page served by their own eMe, and
 * the extension receives a key it can use. Nothing is copied, nothing lands
 * in a clipboard, and nothing is typed except an address they already know.
 *
 * `chrome.identity.launchWebAuthFlow` opens that page in a window the
 * extension cannot read, and hands back only the final redirect. So the
 * page sees a signed-in session the extension never has, and the extension
 * sees a key the page chose to give it.
 *
 * The parts here are pure on purpose: building the URL and reading the
 * result are where this can go wrong, and both are testable without a
 * browser.
 */

/** What a successful connection yields. */
export interface Connection {
  /** Where the eMe API lives — handed back by the page, not typed. */
  apiUrl: string;
  /** An ingest-scoped key, minted for this installation. */
  key: string;
}

export class ConnectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectError";
  }
}

/**
 * The consent page's address, from the one the user browses to.
 *
 * Appended to the base PATH rather than the origin. An eMe client is often
 * served under a prefix — `https://example.com/v2/` — and resolving
 * `/connect-extension` against that gives `https://example.com/connect-extension`,
 * which is a different application or a 404.
 */
export function buildConnectUrl(
  clientUrl: string,
  redirectUri: string,
  extensionId: string,
): string {
  // Checked here, before the window opens, because eMe cannot say anything
  // useful about it. Its page validates that `redirect_uri` is exactly
  // `<extension_id>.chromiumapp.org` — rightly, since accepting anything
  // else would be an open redirect — and all it can report is that the link
  // did not name a valid extension. True, and unactionable: it reads as a
  // fault in eMe when the extension sent the rubbish.
  //
  // The usual cause is an options page left open across a reload. Reloading
  // an extension invalidates the context of pages already open, and
  // `chrome.runtime.id` becomes undefined there, so the link goes out
  // naming "undefined". Reopening the page fixes it, which is why it looks
  // intermittent.
  if (!/^[a-p]{32}$/.test(extensionId)) {
    throw new ConnectError(
      "This page is out of date — the extension was reloaded while it was " +
        "open. Close this options page and open it again from the toolbar, " +
        "then press Connect.",
    );
  }
  if (!redirectUri.startsWith(`https://${extensionId}.chromiumapp.org/`)) {
    // The same invariant eMe checks, checked where it can be explained.
    throw new ConnectError(
      `This extension's callback address (${redirectUri}) does not match its ` +
        `own id. Reload the extension from chrome://extensions and try again.`,
    );
  }

  let base: URL;
  try {
    base = new URL(clientUrl);
  } catch {
    throw new ConnectError(`"${clientUrl}" is not a URL. Paste the address you open eMe at.`);
  }
  if (base.protocol !== "https:" && base.hostname !== "localhost") {
    // A key would otherwise cross the network in clear text.
    throw new ConnectError("eMe must be served over https to connect this way.");
  }

  const path = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  const url = new URL(`${path}connect-extension`, base.origin);
  url.searchParams.set("redirect_uri", redirectUri);
  // So the page can label the key for this installation, and revoke the
  // one it issued last time rather than leaving a trail of live keys.
  url.searchParams.set("extension_id", extensionId);
  return url.toString();
}

/**
 * Read the key and API URL out of the redirect the page sent us to.
 *
 * In the FRAGMENT, not the query: a fragment is never sent to a server, so
 * the key does not appear in an access log along the way.
 */
export function parseConnectResult(redirectUrl: string, clientUrl: string): Connection {
  let url: URL;
  try {
    url = new URL(redirectUrl);
  } catch {
    throw new ConnectError("eMe sent back something that is not a URL.");
  }

  const params = new URLSearchParams(url.hash.replace(/^#/, ""));
  const denied = params.get("error");
  if (denied) {
    throw new ConnectError(
      denied === "access_denied" ? "Connection was declined." : `eMe refused: ${denied}`,
    );
  }

  const key = params.get("key");
  const apiUrl = params.get("api_url");
  if (!key) throw new ConnectError("eMe did not send a key back.");
  if (!apiUrl) throw new ConnectError("eMe did not say where its API is.");

  // The API must be the same origin as the eMe the user named.
  //
  // Without this, a page at an address someone was talked into pasting
  // could return a key of its own alongside an API URL it controls, and
  // every conversation collected afterwards would be posted there. The
  // user vouched for one origin; this is what holds the answer to it.
  let apiOrigin: string;
  let clientOrigin: string;
  try {
    apiOrigin = new URL(apiUrl).origin;
    clientOrigin = new URL(clientUrl).origin;
  } catch {
    throw new ConnectError("eMe sent back an API address that is not a URL.");
  }
  if (apiOrigin !== clientOrigin) {
    throw new ConnectError(
      `eMe pointed at a different server (${apiOrigin}) than the one you ` +
        `connected to (${clientOrigin}). Nothing has been saved.`,
    );
  }

  return { apiUrl: apiUrl.replace(/\/+$/, ""), key };
}

/**
 * The permission the extension needs to reach that API.
 *
 * Asked for as an optional permission: the host is the user's own server
 * and cannot be known at build time. Declining leaves the extension unable
 * to deliver anything, so it is requested here rather than discovered on
 * the first failed sync.
 */
export async function grantApiAccess(apiUrl: string): Promise<boolean> {
  const origin = `${new URL(apiUrl).origin}/*`;
  if (await chrome.permissions.contains({ origins: [origin] })) return true;
  return chrome.permissions.request({ origins: [origin] });
}
