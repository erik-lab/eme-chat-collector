/**
 * The settings page: the eMe URL, the key, and which providers are on.
 *
 * Deliberately plain. The one field that cannot be removed is the URL —
 * self-hosting means the user has to say *which* eMe — and with the connect
 * flow (backlog) the key field goes away too, leaving that URL as the only
 * thing anyone ever types.
 */

import { ConnectError, buildConnectUrl, grantApiAccess, parseConnectResult } from "./connect.js";
import { loadSettings, saveSettings, loadWatermarks } from "./settings.js";
import { PROVIDERS } from "./providers/index.js";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

async function render(): Promise<void> {
  const settings = await loadSettings();
  $<HTMLInputElement>("base-url").value = settings?.baseUrl ?? "";
  $<HTMLInputElement>("api-key").value = settings?.apiKey ?? "";

  const list = $("providers");
  list.replaceChildren();
  const watermarks = await loadWatermarks();
  for (const provider of PROVIDERS) {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = provider.source;
    box.checked = settings?.enabled.includes(provider.source) ?? false;
    const synced = watermarks[provider.source];
    label.append(
      box,
      document.createTextNode(
        ` ${provider.source}${synced === undefined ? " — never synced" : ` — up to ${synced}`}`,
      ),
    );
    list.append(label);
  }
}

function checkedProviders(): string[] {
  return [...document.querySelectorAll<HTMLInputElement>("#providers input:checked")].map(
    (box) => box.value,
  );
}

$("save").addEventListener("click", async () => {
  const enabled = checkedProviders();
  const baseUrl = $<HTMLInputElement>("base-url").value.trim();

  // The eMe host cannot be in the manifest — it is the user's own server, and
  // this extension ships knowing no host at all. So it is an optional
  // permission, granted here, for the one origin the user just named.
  //
  // Without it the upsert fails on CORS from the service worker, which looks
  // like a server problem rather than a missing permission.
  if (!(await requestHostAccess(baseUrl))) {
    $("status").textContent =
      `Not saved: this extension needs permission to reach ${baseUrl}. ` +
      `Click Save again and allow it.`;
    return;
  }

  await saveSettings({ baseUrl, apiKey: $<HTMLInputElement>("api-key").value.trim(), enabled });
  $("status").textContent = "Saved.";
});

async function requestHostAccess(baseUrl: string): Promise<boolean> {
  let origin: string;
  try {
    origin = `${new URL(baseUrl).origin}/*`;
  } catch {
    return false;
  }
  if (await chrome.permissions.contains({ origins: [origin] })) return true;
  return chrome.permissions.request({ origins: [origin] });
}

/**
 * Connect without the user handling a key.
 *
 * They give the address they browse to — which they know — and eMe hands
 * back both the key and its own API address, which is the field people get
 * wrong. So the flow removes two chances to make a mistake, not one.
 */
$("connect").addEventListener("click", async () => {
  const clientUrl = $<HTMLInputElement>("client-url").value.trim();
  $("status").textContent = "Opening eMe…";

  try {
    // `chrome.runtime.id` is undefined in a page whose extension has been
    // reloaded underneath it. Read defensively so buildConnectUrl can say
    // so, rather than passing undefined into a template and sending eMe a
    // link that names an extension called "undefined".
    const extensionId = chrome.runtime?.id ?? "";
    const redirectUri = chrome.identity.getRedirectURL("connect");
    const opened = buildConnectUrl(clientUrl, redirectUri, extensionId);
    const redirected = await chrome.identity.launchWebAuthFlow({
      url: opened,
      interactive: true,
    });
    if (!redirected) {
      // Also what a wrong address looks like. The consent page lives at the
      // client's own base path, so an eMe served under a prefix and given
      // without it opens a 404 in a window that then just sits there — and
      // "closed without answering" would send someone hunting for a fault
      // in their eMe rather than checking what they typed.
      throw new ConnectError(
        `No answer from ${opened}. Either the window was closed, or that is ` +
          `not where your eMe is — use the full address you open it at, ` +
          `including any path such as /v2/.`,
      );
    }

    const { apiUrl, key } = parseConnectResult(redirected, clientUrl);

    // Asked for before anything is stored. Declining leaves a saved key
    // that can never be used, which looks like a broken connection.
    if (!(await grantApiAccess(apiUrl))) {
      $("status").textContent =
        `Not connected: the extension needs permission to reach ${apiUrl}.`;
      return;
    }

    const enabled = checkedProviders();
    await saveSettings({ baseUrl: apiUrl, apiKey: key, enabled });
    $<HTMLInputElement>("base-url").value = apiUrl;
    $<HTMLInputElement>("api-key").value = key;
    $("status").textContent = `Connected to ${apiUrl}. Nothing was copied or typed.`;
    await render();
  } catch (error) {
    $("status").textContent =
      error instanceof ConnectError ? error.message : `Could not connect: ${String(error)}`;
  }
});

$("forget").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ kind: "forget" });
  $("status").textContent = "Forgotten. The next sync will re-send everything.";
  await render();
});

$("sync").addEventListener("click", async () => {
  $("status").textContent = "Syncing…";
  // Whatever happened, including the errors. A sync that failed and said
  // nothing is worse than one that failed loudly.
  const reports = await chrome.runtime.sendMessage({ kind: "sync-now" });
  $("status").textContent = JSON.stringify(reports, null, 2);
  await render();
});

void render();
