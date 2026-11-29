/**
 * The service worker.
 *
 * MV3 workers are killed whenever the browser feels like it, so nothing is
 * held in memory between runs: the watermark lives in `chrome.storage.local`
 * and an alarm — not a timer — brings the worker back.
 *
 * Nothing is collected until the user has entered their eMe URL and key and
 * switched a provider on. An extension that started shipping conversations
 * the moment it was installed would be exactly the thing this project exists
 * to object to.
 */

import { BUILD_ID } from "./build-info.js";
import {
  clearWatermarks,
  clearCooldown,
  loadCooldowns,
  loadSettings,
  loadWatermarks,
  setCooldown,
  setWatermark,
} from "./settings.js";
import { PROVIDERS, providerBySource } from "./providers/index.js";
import { confirmCollecting, heldState } from "./collector.js";
import { pace } from "./pace.js";
import { shouldContinueSoon } from "./schedule.js";
import { syncProvider, watermarkToStore, type SyncReport } from "./sync.js";

const ALARM = "eme-sync";
const PERIOD_MINUTES = 60;

/**
 * A one-shot follow-up, for when a run ended with known work left.
 *
 * Each run is capped so no single sync walks an entire account, which is
 * right. Waiting the full hour to resume is not: a first sync of 761
 * conversations would take thirty hours, and the user has no reason to think
 * it is still going.
 *
 * An alarm rather than a loop because MV3 service workers are killed
 * whenever the browser likes. A long-running backfill in memory would stop
 * silently partway; an alarm survives the worker dying.
 */
const CONTINUE_ALARM = "eme-sync-continue";
const CONTINUE_MINUTES = 1;

chrome.runtime.onInstalled.addListener(() => {
  void chrome.alarms.create(ALARM, { periodInMinutes: PERIOD_MINUTES });
  void resumeIfUnfinished();
});

// A browser restart. The periodic alarm survives it; a pending one-shot
// continuation does not.
chrome.runtime.onStartup.addListener(() => {
  void resumeIfUnfinished();
});

/**
 * Pick a backfill back up after a reload or a restart.
 *
 * Reloading the extension destroys its pending alarms, and the one-shot
 * continuation is how a capped run arranges the next one. So a reload part
 * way through a backfill silently drops it back to the hourly schedule, and
 * the work crawls instead of finishing.
 *
 * That is not hypothetical: a 761-conversation backfill reached 82 over an
 * afternoon of frequent reloads, when a minute-apart chain would have
 * finished it in half an hour. Nothing reported a problem, because nothing
 * had failed — the schedule had simply been forgotten.
 *
 * So the last report is consulted at startup, and an unfinished one is
 * resumed. It reads the stored report rather than syncing unconditionally:
 * starting a provider sync on every reload would hammer the providers
 * during development, which is when reloads happen most.
 */
async function resumeIfUnfinished(): Promise<void> {
  const stored = await chrome.storage.local.get("lastReports");
  const reports = (stored.lastReports as SyncReport[] | undefined) ?? [];
  if (shouldContinueSoon(reports)) {
    await chrome.alarms.create(CONTINUE_ALARM, { delayInMinutes: CONTINUE_MINUTES });
  }
}

/** Clicking the toolbar icon opens the settings page. */
chrome.action.onClicked.addListener(() => {
  void chrome.runtime.openOptionsPage();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM || alarm.name === CONTINUE_ALARM) void syncAll();
});

/** The popup asks for a sync, or for the last run's report. */
chrome.runtime.onMessage.addListener((message: unknown, _sender, respond) => {
  const kind = (message as { kind?: unknown } | null)?.kind;
  if (kind === "sync-now") {
    const source = (message as { source?: unknown }).source;
    void (typeof source === "string" ? syncOne(source) : syncAll())
      // The build stamp travels with the result, so a report pasted into a
      // bug thread says which code produced it.
      .then((reports) => respond({ buildId: BUILD_ID, ranAt: new Date().toISOString(), reports }))
      .catch((error: unknown) => respond({ buildId: BUILD_ID, error: String(error) }));
    return true; // response is async
  }
  if (kind === "forget") {
    const source = (message as { source?: unknown }).source;
    void clearWatermarks(typeof source === "string" ? [source] : undefined).then(() =>
      respond({ ok: true }),
    );
    return true;
  }
  if (kind === "last-report") {
    void chrome.storage.local.get("lastReports").then((s) => respond(s.lastReports ?? []));
    return true;
  }
  return false;
});

/**
 * How long a lock may go unrefreshed before another run may take it.
 *
 * Short, because a live run REFRESHES it — see the heartbeat below. The
 * first version set it once at the start and waited fifteen minutes before
 * considering it stale, which meant a worker killed mid-run stopped
 * collection dead for a quarter of an hour. MV3 kills workers whenever it
 * likes, so that was not a rare case; it was the normal one.
 */
const LOCK_STALE_MS = 2 * 60 * 1000;
const LOCK_KEY = "syncHeartbeatAt";

/**
 * Run the enabled providers, unless a run is already going.
 *
 * Without this, two alarms can overlap: a run now takes longer than the
 * minute between continuations, so the next one fires while the first is
 * still fetching. That doubles the request rate against providers we are
 * deliberately being gentle with, and races two writers on the same
 * watermark.
 *
 * The lock is in storage rather than in memory because the worker that took
 * it may not be the one that would check it.
 */
export async function syncAll(): Promise<SyncReport[]> {
  const settings = await loadSettings();
  if (settings === null) return [];

  const held = await chrome.storage.local.get(LOCK_KEY);
  const beat = held[LOCK_KEY] as number | undefined;
  if (beat !== undefined && Date.now() - beat < LOCK_STALE_MS) {
    // Another run is going. Come back shortly rather than returning
    // silently: this path used to skip recordReports, so it also skipped
    // scheduling the next run — one overlap would drop a backfill back to
    // the hourly alarm and nothing would say why.
    await chrome.alarms.create(CONTINUE_ALARM, { delayInMinutes: CONTINUE_MINUTES });
    return [];
  }
  await chrome.storage.local.set({ [LOCK_KEY]: Date.now() });

  try {
    const reports: SyncReport[] = [];
    for (const adapter of PROVIDERS) {
      if (!settings.enabled.includes(adapter.source)) continue;
      reports.push(await runOne(adapter.source));
    }
    await recordReports(reports);
    return reports;
  } finally {
    await chrome.storage.local.remove(LOCK_KEY);
  }
}

async function syncOne(source: string): Promise<SyncReport[]> {
  const reports = [await runOne(source)];
  await recordReports(reports);
  return reports;
}

async function runOne(source: string): Promise<SyncReport> {
  const empty = (errors: string[]): SyncReport => ({
    source,
    listed: 0,
    changed: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    empty: 0,
    messageCounts: [],
    errors,
    watermark: undefined,
    truncated: false,
  });

  const settings = await loadSettings();
  if (settings === null) return empty(["eMe URL and API key are not set"]);

  const adapter = providerBySource(source);
  if (adapter === undefined) return empty([`no adapter for "${source}"`]);

  // A provider that told us to stop is left alone until it said we could
  // come back. Reported rather than skipped silently: nothing happening is
  // indistinguishable from something broken.
  const cooldowns = await loadCooldowns();
  const until = cooldowns[source];
  if (until !== undefined && Date.now() < until) {
    const minutes = Math.ceil((until - Date.now()) / 60_000);
    return empty([
      `${source} rate-limited us; leaving it alone for another ${minutes} minute(s)`,
    ]);
  }
  if (until !== undefined) await clearCooldown(source);

  // Say so before collecting anything.
  //
  // eMe cannot otherwise tell a source that is set up and caught up from
  // one that was never switched on: an arriving conversation was its only
  // signal, and a source with nothing new produces none. Re-ticking Grok,
  // syncing, and watching the inventory read "Not collecting" for ever was
  // exactly that.
  //
  // At the start of every sync, not only when the box is ticked, so a lost
  // announcement heals itself. No total yet — nothing has been listed — so
  // the field is omitted and eMe keeps whatever was last reported.
  //
  // Not awaited for its result: an older eMe has no such endpoint, and a
  // 404 must not stop conversations being collected.
  //
  // Only for a source that is actually switched on. A sync can be asked
  // for by name, and announcing an engine the user has just unticked would
  // undo their Disconnect from the other direction.
  if (settings.enabled.includes(source)) await confirmCollecting(settings, source);

  const watermarks = await loadWatermarks();
  let since = watermarks[source];

  // No local watermark: ask eMe where to resume.
  //
  // That happens on a fresh install, on a new machine, and after a
  // disconnect. Without this the extension would re-collect an entire
  // history it already delivered — hundreds of paced requests to discover
  // nothing changed — and after a DELETE in the client it would do the
  // opposite and never re-collect what was removed.
  //
  // Only when the local one is absent. Preferring eMe's answer always
  // would mean a mild over-fetch on every single sync, and the local
  // watermark is both correct and free when it exists.
  if (since === undefined) {
    const held = await heldState(settings, [source]);
    const newest = held?.[source]?.newest;
    if (newest) since = newest;
  }

  const report = await syncProvider(adapter, settings, {
    since,
    // Disconnect has to stop a run that is already going. The loop pauses
    // five seconds between conversations, so without this up to a couple
    // of minutes of sends kept arriving after the button was pressed.
    //
    // Settings are re-read from storage each time rather than closed over:
    // the popup writes the unticked box to storage BEFORE it tells eMe, so
    // storage is where the current answer is.
    stillWanted: async () => {
      const current = await loadSettings();
      return current !== null && current.enabled.includes(source);
    },
    // The heartbeat, hung on the pause the loop already takes between
    // conversations. A live run keeps the lock fresh; a worker that dies
    // stops refreshing it and the lock expires in a couple of minutes
    // rather than holding collection up for fifteen.
    sleep: async (ms) => {
      await chrome.storage.local.set({ [LOCK_KEY]: Date.now() });
      await pace(ms);
    },
  });

  const nextWatermark = watermarkToStore(report, watermarks[source]);
  if (nextWatermark !== undefined) await setWatermark(source, nextWatermark);

  // The provider's own count, once this run has actually seen it — only a
  // full sweep walks the list to the end, which is also the run during
  // which "7 of 764" is worth showing.
  //
  // Not when the run stopped because the source was switched off: that
  // call would announce it as collecting again and undo the Disconnect
  // that stopped it, which is the bug this release exists to fix, one
  // layer up.
  if (report.providerTotal !== undefined && report.stoppedBecauseDisconnected !== true) {
    await confirmCollecting(settings, source, report.providerTotal);
  }
  if (report.cooldownMs !== undefined) {
    await setCooldown(source, Date.now() + report.cooldownMs);
  }
  return report;
}

async function recordReports(reports: SyncReport[]): Promise<void> {
  // Kept so the popup can show what happened, including the errors. A sync
  // that failed and said nothing is worse than one that failed loudly.
  await chrome.storage.local.set({
    lastReports: reports,
    lastRunAt: new Date().toISOString(),
    buildId: BUILD_ID,
  });

  if (shouldContinueSoon(reports)) {
    await chrome.alarms.create(CONTINUE_ALARM, { delayInMinutes: CONTINUE_MINUTES });
  }
}
