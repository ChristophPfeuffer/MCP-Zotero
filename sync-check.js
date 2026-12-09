// The check behind the hybrid mode: is Zotero desktop's local copy of a
// library at the Web API's version, so that reads may go to the local API?
//
// It asks the companion plugin (zotero-plugin/, endpoints under
// PLUGIN_BASE) for the library's sync state, lets Zotero sync when something
// is pending, and compares the version of Zotero's last sync with the Web
// API's. Contract: docs/handoff-mcp-local-web-auto.md ("Plugin contract");
// design and measurements: docs/design-local-web-sync.md.
//
// Read-only towards Zotero's data. POST /mcp-zotero/sync starts Zotero's own
// sync, which may upload local changes — the same as Zotero's auto-sync.
//
// Decision: a library is verified only if all of these hold:
//   1. the plugin answers 200 with sync enabled;
//   2. nothing is pending (syncInProgress, unsynced or deleted objects or
//      settings, files to upload) — else Zotero syncs once (POST sync) and
//      the state after it must have nothing pending;
//   3. the Web API answers 304 to If-Modified-Since-Version: <libraryVersion>
//      — else Zotero syncs once (if it hasn't in this check) and the Web API
//      is asked once more.
//   Any other outcome → not verified, with a short reason; the caller then
//   reads through the Web API.
// Why: the Web API is the main source (Uwe, 2026-12-05). The plugin's
//   libraryVersion is the Web version of Zotero's last completed sync, so a
//   304 means the server has nothing newer; with nothing pending locally the
//   two copies are the same. Full-text uploads raise the library version too
//   (TJW75D5N: full text 13195, item 13194), so step 3 covers full text.
// Alternatives: comparing object versions of the local API (they are not Web
//   versions); reading zotero.sqlite (WAL, lock: design doc finding 7);
//   items?since=<libraryVersion> per task (finer, two requests; a later
//   optimisation).
//
// Decision: fixed timeouts, measured maximum × 2.5 (TIMEOUTS); on a timeout
//   the check fails and the call uses the Web API. No polling after a 202
//   (sync still running): the sync budget is spent.
// Why: the check must cost little when the plugin is missing or Zotero is
//   closed, and a hanging check must never hold a tool call (Uwe,
//   2026-12-06).
// Alternatives: a ZOTERO_SYNC_TIMEOUT setting (120 s proposed earlier);
//   polling sync-state until syncInProgress is false.
//
// Decision: a positive result is kept CACHE_MS (30 s) per library; a
//   negative one is not kept. Checks of the same library at the same time
//   share one run.
// Why: several bulk calls in a row need one check, not one each; a negative
//   result may turn positive as soon as auto-sync is done (Uwe, 2026-12-06).
// Alternatives: no cache; caching negative results too.

import { PLUGIN_BASE, WEB_BASE } from "./source.js";

const TIMEOUTS = Object.freeze({
  state: 65, // GET sync-state: 20–25 ms (Mac mini), 39–55 ms cold (Alienware)
  sync: 5000, // POST sync: up to 2.0 s right after a Web change
  web: 3800, // Web API version request: up to 1.5 s
});
// The client waits this much longer than the plugin's own sync timeout, so
// the plugin's 202 can still arrive.
const SYNC_GRACE_MS = 1000;
const CACHE_MS = 30_000;

// What is pending in a sync state, as short phrases ([] = nothing).
function pendingOf(state) {
  const out = [];
  if (state.syncInProgress) out.push("a sync is running");
  for (const [group, verb] of [["unsynced", "changed"], ["deleted", "deleted"]]) {
    for (const [kind, value] of Object.entries(state[group] || {})) {
      const n = Array.isArray(value) ? value.length : Number(value) || 0;
      if (n) out.push(`${n} ${kind}${n === 1 ? "" : "s"} ${verb} locally`);
    }
  }
  const files = (state.filesToUpload || []).length;
  if (files) out.push(`${files} file${files === 1 ? "" : "s"} to upload`);
  return out;
}

// A reason from a non-200 answer of the plugin.
function pluginFailure(status, text) {
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Zotero's server answers an unknown endpoint with plain text
  }
  if (status === 404 && !body) return "Zotero plugin not installed";
  if (body && body.error) return `Zotero plugin: ${body.error}${Array.isArray(body.missing) ? ` (${body.missing.join(", ")})` : ""}`;
  return `Zotero plugin answered HTTP ${status}`;
}

// fetch with a timeout; {status, text, headers} or {error}.
async function request(url, opts, timeoutMs) {
  try {
    const res = await globalThis.fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  } catch (e) {
    const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { error: timedOut ? `no answer within ${timeoutMs} ms` : (e && e.message) || String(e) };
  }
}

// One check context. apiKey: for the Web version request. now(): clock
// (tests). timeouts: TIMEOUTS unless given.
//   check(library)       {verified, reason?, libraryVersion?, synced, ms, cached}
//                        library as the Web API names it: groups/<id> or
//                        users/<userID>
//   checkAll(libraries)  {verified, reason?}: verified only if every library
//                        is; reason names the first that isn't
//   clear()              forget cached results
function createSyncCheck({ apiKey = "", now = () => Date.now(), timeouts = TIMEOUTS } = {}) {
  const verifiedAt = new Map(); // library → {at, result}
  const running = new Map(); // library → Promise

  async function readState(library) {
    const r = await request(`${PLUGIN_BASE}/sync-state?library=${encodeURIComponent(library)}`, {}, timeouts.state);
    if (r.error) return { reason: `Zotero not reachable (${r.error})` };
    if (r.status !== 200) return { reason: pluginFailure(r.status, r.text) };
    try {
      return { state: JSON.parse(r.text) };
    } catch {
      return { reason: "Zotero plugin: answer is not JSON" };
    }
  }

  async function runSync(library) {
    const r = await request(
      `${PLUGIN_BASE}/sync`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ library, timeoutSeconds: Math.ceil(timeouts.sync / 1000) }) },
      timeouts.sync + SYNC_GRACE_MS
    );
    if (r.error) return { reason: `Zotero sync: ${r.error}` };
    if (r.status === 202) return { reason: `Zotero sync still running after ${timeouts.sync / 1000} s` };
    if (r.status === 409) return { reason: "sync is not set up in Zotero" };
    if (r.status !== 200) return { reason: pluginFailure(r.status, r.text) };
    let state;
    try {
      state = JSON.parse(r.text);
    } catch {
      return { reason: "Zotero plugin: answer is not JSON" };
    }
    const errors = (state.sync && state.sync.errors) || [];
    if (!state.sync || !state.sync.ok) return { reason: `Zotero sync failed${errors.length ? `: ${errors[0]}` : ""}` };
    return { state };
  }

  // 304 → {same: true}; 200 → {same: false, webVersion}; else {reason}.
  async function compareWeb(library, libraryVersion) {
    const headers = { "If-Modified-Since-Version": String(libraryVersion), ...(apiKey ? { "Zotero-API-Key": apiKey } : {}) };
    const r = await request(`${WEB_BASE}/${library}/items?limit=1&format=keys`, { headers }, timeouts.web);
    if (r.error) return { reason: `Web API version check: ${r.error}` };
    if (r.status === 304) return { same: true };
    if (r.status === 200) return { same: false, webVersion: Number(r.headers.get("Last-Modified-Version")) || null };
    return { reason: `Web API version check: HTTP ${r.status}` };
  }

  async function verify(library) {
    let synced = false;
    let { state, reason } = await readState(library);
    if (!state) return { verified: false, reason, synced };
    if (state.syncEnabled === false) return { verified: false, reason: "sync is not set up in Zotero", synced };

    const syncOnce = async () => {
      synced = true;
      const after = await runSync(library);
      if (!after.state) return after.reason;
      state = after.state;
      const left = pendingOf(state);
      return left.length ? `still pending after Zotero's sync: ${left.join(", ")}` : null;
    };

    if (pendingOf(state).length) {
      const failed = await syncOnce();
      if (failed) return { verified: false, reason: failed, synced };
    }
    let web = await compareWeb(library, state.libraryVersion);
    if (web.same === false && !synced) {
      const failed = await syncOnce();
      if (failed) return { verified: false, reason: failed, synced };
      web = await compareWeb(library, state.libraryVersion);
    }
    if (web.reason) return { verified: false, reason: web.reason, synced };
    if (!web.same) {
      return { verified: false, reason: `Web API is ahead (Zotero synced up to ${state.libraryVersion}, Web API at ${web.webVersion ?? "?"})`, synced };
    }
    return { verified: true, libraryVersion: state.libraryVersion, synced };
  }

  async function check(library) {
    const hit = verifiedAt.get(library);
    if (hit && now() - hit.at < CACHE_MS) return { ...hit.result, ms: 0, cached: true };
    if (running.has(library)) return running.get(library);
    const start = now();
    const p = verify(library)
      .then((result) => {
        const out = { ...result, ms: now() - start, cached: false };
        if (out.verified) verifiedAt.set(library, { at: now(), result });
        return out;
      })
      .finally(() => running.delete(library));
    running.set(library, p);
    return p;
  }

  async function checkAll(libraries) {
    const results = await Promise.all(libraries.map((lib) => check(lib)));
    const failed = results.findIndex((r) => !r.verified);
    if (failed === -1) return { verified: true };
    return { verified: false, reason: `${libraries[failed]}: ${results[failed].reason}` };
  }

  return { check, checkAll, clear: () => verifiedAt.clear() };
}

export { createSyncCheck, pendingOf, TIMEOUTS, CACHE_MS, SYNC_GRACE_MS };
