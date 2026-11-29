/**
 * The settings page: the eMe URL, the key, and which providers are on.
 *
 * Deliberately plain. The one field that cannot be removed is the URL —
 * self-hosting means the user has to say *which* eMe — and with the connect
 * flow (backlog) the key field goes away too, leaving that URL as the only
 * thing anyone ever types.
 */

import { ConnectError, buildConnectUrl, grantApiAccess, parseConnectResult } from "./connect.js";
import { confirmCollecting, disconnectSource } from "./collector.js";
import {
  clearWatermark,
  loadSettings,
  loadWatermarks,
  saveSettings,
} from "./settings.js";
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

    // Disconnect, not just unticking.
    //
    // Unticking stops this browser quietly; eMe goes on believing the
    // source is collecting and its row sits there reading "last collected
    // 3 days ago" with no way to tell that from a slow week. Disconnect
    // says so, so the inventory can offer to keep or delete what was
    // collected.
    const stop = document.createElement("button");
    stop.textContent = "Disconnect";
    stop.className = "linkish";
    stop.addEventListener("click", () => void disconnect(provider.source, box));
    label.append(document.createTextNode(" "), stop);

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

  const apiKey = $<HTMLInputElement>("api-key").value.trim();
  await saveSettings({ baseUrl, apiKey, enabled });

  // Tell eMe which engines are on, now, rather than letting it infer them
  // from conversations arriving later. A ticked engine whose history is
  // already complete sends nothing, so inference left it reading "Not
  // collecting" for ever — and a brand-new one did not appear in the
  // inventory at all until its first conversation landed.
  //
  // Best effort. An older eMe has no such endpoint and the save is still a
  // save; the next sync announces it again anyway.
  // Re-read rather than reusing the values from the fields: loadSettings is
  // where the base URL gets its trailing slashes stripped, and a URL ending
  // in "/" would build ".../v2/api//collector/sources/grok".
  const saved = await loadSettings();
  const announced = await Promise.all(
    enabled.map((source) => (saved === null ? false : confirmCollecting(saved, source))),
  );
  const missed = enabled.filter((_, i) => !announced[i]);
  $("status").textContent =
    missed.length === 0
      ? "Saved."
      : `Saved. eMe was not told about ${missed.join(", ")} — the next sync will tell it.`;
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

/**
 * Stop collecting one source, and tell eMe.
 *
 * Deletes nothing. eMe keeps the conversations and asks the owner, in the
 * client, whether to keep or delete them — this key can only add
 * conversations, and giving it the power to wipe a history would undo the
 * reason for scoping it.
 */
async function disconnect(source: string, box: HTMLInputElement): Promise<void> {
  const settings = await loadSettings();
  if (settings === null) {
    $("status").textContent = "Connect to eMe first.";
    return;
  }
  if (!window.confirm(`Stop collecting ${source} in this browser?\n\nNothing is deleted.`)) {
    return;
  }

  // Stop locally FIRST. If telling eMe fails, the honest state is that
  // this browser has stopped — doing it the other way round could leave
  // eMe told and the extension still collecting, which is the one
  // combination nobody could diagnose.
  box.checked = false;
  await saveSettings({ ...settings, enabled: checkedProviders() });
  // Reconnecting then asks eMe where to resume, which is right whichever
  // way the keep-or-delete question is answered.
  await clearWatermark(source);

  const result = await disconnectSource(settings, source);
  $("status").textContent = result.ok
    ? `Stopped collecting ${source}. ${result.retained} conversation(s) kept in eMe — ` +
      `delete them there if you want them gone.${result.detail ? ` (${result.detail})` : ""}`
    : `Stopped collecting ${source} here, but eMe was not told: ${result.detail}`;
  await render();
}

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
