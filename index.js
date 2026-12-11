// Custom MCP server: unified Zotero access (search, metadata, fulltext,
// annotations, children) across every library the API key can see.
//
// No library ID needs to be configured at all. Unless a tool call explicitly
// pins a library_id, every lookup automatically checks "My Library" plus every
// group the key has access to, and tags results with which library they came
// from. This is slower per call (one request per library instead of one
// total) but means you never have to look up or remember a numeric ID.
//
// Configuration is via environment variables:
//
//   ZOTERO_LOCAL      "true" to use Zotero's local API, "false" (default) to
//                     use the Zotero Web API (base URLs: source.js)
//   ZOTERO_API_KEY    Required when ZOTERO_LOCAL=false. Not needed for local reads.
//
// In local mode there's only ever one library (whatever's open in Zotero), so
// none of the multi-library logic below applies there.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { pathToFileURL, fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { buildPdfDocument, buildHtmlDocument, buildIndexDocument, search as searchDocument, outline as outlineDocument, locateChapter, restrictDocument, pageNumberKind, pageNumberValue as pageNumberValueOf, pageRef, pageRangeRef, resolvePages, restrictToPositions, blockJson, textPlausibility, plausibilityNotes } from "./document.js";
import { analysisFingerprint } from "./analysis-fingerprint.js";
import { createWriter, parseMarker } from "./zotero-write.js";
import { createJobManager } from "./jobs.js";
import { buildInfo } from "./build-info.js";
import { homedir } from "node:os";
import { readPdf, openPdfDocument, renderRegion, snapshotHtml, parseHtml, isZip, closePdf } from "./pdf-engine.js";
import { createSources, readMode, isLocalUrl } from "./source.js";

const API_KEY = process.env.ZOTERO_API_KEY || "";
// Which API a read goes to: source.js (the configured mode, chosen per tool
// call by defineTool).
const sources = createSources({ mode: readMode(process.env), apiKey: API_KEY });

if (!sources.configured.local && !API_KEY && !process.argv.includes("--list-tools")) {
  console.error(
    "[zotero-annotations] Warning: ZOTERO_API_KEY is not set. " +
      "Required for any Web API calls. Create one at https://www.zotero.org/settings/keys"
  );
}

// ---------------------------------------------------------------------------
// Error formatting: turn a failed HTTP response into a concrete, debuggable
// error — status code meaning, Zotero's own (non-confidential) error message
// if present, and the endpoint that was hit (with the API key redacted).
// ---------------------------------------------------------------------------

const STATUS_MEANINGS = {
  400: "Bad Request — the request was malformed (check item_key / query syntax).",
  403: "Forbidden — invalid API key, or the key doesn't have permission for this library.",
  404: "Not Found — no such item/collection at this path in this library.",
  409: "Conflict — the library is locked, e.g. a sync is in progress.",
  412: "Precondition Failed — a version/ETag mismatch (relevant only for write requests).",
  429: "Too Many Requests — rate-limited by Zotero. Wait before retrying; reduce concurrent calls.",
  500: "Internal Server Error — a problem on Zotero's servers, not in this code.",
  503: "Service Unavailable — Zotero's servers are down or under maintenance.",
};

// An Error for a failed Zotero response: what the status means, Zotero's own
// message, and the endpoint with the API key redacted. Carries .status (and
// .zoteroMessage) so callers can tell a 404 from real failures.
function buildApiError(url, status, statusText, bodyText) {
  const safeUrl = API_KEY ? url.split(API_KEY).join("***REDACTED***") : url;

  let zoteroMessage = null;
  let zoteroErrorCode = null;
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed === "object") {
        zoteroMessage = parsed.message || null;
        zoteroErrorCode = parsed.errorCode || null;
      }
    } catch {
      // Body wasn't JSON — fine, we just won't have a parsed message from it.
    }
  }

  const meaning =
    isLocalUrl(url) && status === 403
      ? `Forbidden - Zotero's local API is not enabled (or refused the request). ${LOCAL_API_SETTING}`
      : STATUS_MEANINGS[status] || "Unrecognized status — see the Zotero Web API docs.";
  const lines = [
    `Zotero API error: HTTP ${status}${statusText ? " " + statusText : ""}`,
    `Endpoint: ${safeUrl}`,
    `Meaning: ${meaning}`,
  ];
  if (zoteroMessage) {
    lines.push(`Zotero says: "${zoteroMessage}"${zoteroErrorCode ? ` (errorCode: ${zoteroErrorCode})` : ""}`);
  } else if (bodyText) {
    lines.push(`Raw response body: ${bodyText.slice(0, 300)}`);
  }

  const err = new Error(lines.join("\n"));
  err.status = status;
  err.zoteroMessage = zoteroMessage;
  err.zoteroErrorCode = zoteroErrorCode;
  return err;
}

// ---------------------------------------------------------------------------
// Network errors: Node's fetch() reports an unreachable server only as the
// opaque "TypeError: fetch failed" (the real reason is in err.cause.code).
// Turn that into an actionable message. The most common cause in local mode is
// that the Zotero desktop app simply is not running.
//
// Line 1 of the message is self-contained on purpose: some callers (e.g. the
// search error list) only show the first line.
// ---------------------------------------------------------------------------

const LOCAL_API_SETTING =
  'In Zotero, enable Settings > Advanced > "Allow other applications on this computer to communicate with Zotero".';

const TLS_ERROR_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
]);

// True only for genuine network-level failures, so unrelated errors pass through unchanged.
function isNetworkError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.cause && typeof err.cause === "object" && err.cause.code) return true;
  if (err instanceof TypeError && /fetch failed/i.test(err.message || "")) return true;
  return err.name === "AbortError" || err.name === "TimeoutError";
}

// An Error for a request that never got an answer (connection refused, DNS,
// TLS, timeout): which server, the likely cause and what to try; the API key
// is redacted. Marked .networkError.
function buildNetworkError(url, err, useLocal = isLocalUrl(url)) {
  const code = (err && err.cause && err.cause.code) || (err && err.code) || null;
  const detail = code || (err && err.message) || "unknown network error";
  const safeUrl = API_KEY ? url.split(API_KEY).join("***REDACTED***") : url;
  const timedOut =
    err && (err.name === "AbortError" || err.name === "TimeoutError");

  let headline;
  const hints = [];

  if (useLocal) {
    const where = "Zotero's local API (127.0.0.1:23119)";
    if (code === "ECONNREFUSED") {
      headline = `Cannot reach ${where}: connection refused - the Zotero desktop app does not seem to be running.`;
      hints.push("Start Zotero and try again.");
      hints.push(`If Zotero is running, check the local API setting. ${LOCAL_API_SETTING}`);
    } else if (timedOut || code === "ETIMEDOUT" || (code && code.startsWith("UND_ERR_") && code.includes("TIMEOUT"))) {
      headline = `Cannot reach ${where}: the request timed out - Zotero may be busy, starting up, or blocked.`;
      hints.push("Wait a moment and retry; make sure Zotero is running and not showing a modal dialog.");
    } else {
      headline = `Cannot reach ${where}: ${detail}.`;
      hints.push("Make sure the Zotero desktop app is running, then retry.");
      hints.push(`Local API setting: ${LOCAL_API_SETTING}`);
    }
    hints.push("Alternative: switch to Web API mode (ZOTERO_LOCAL=false plus ZOTERO_API_KEY) - it works without the Zotero app.");
  } else {
    const where = "the Zotero Web API (api.zotero.org)";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      headline = `Cannot reach ${where}: DNS lookup failed (${code}) - no internet connection or a DNS problem.`;
      hints.push("Check your internet connection and retry.");
    } else if (TLS_ERROR_CODES.has(code)) {
      headline = `Cannot reach ${where}: TLS certificate problem (${code}) - possibly a proxy or security tool inspecting HTTPS traffic.`;
      hints.push("The certificate of the connection could not be verified.");
    } else if (timedOut || code === "ETIMEDOUT" || code === "ECONNRESET" || (code && code.startsWith("UND_ERR_") && code.includes("TIMEOUT"))) {
      headline = `Cannot reach ${where}: the connection timed out or was interrupted (${detail}).`;
      hints.push("Check your internet connection, VPN, proxy or firewall, then retry.");
    } else {
      headline = `Cannot reach ${where}: ${detail}.`;
      hints.push("Check your internet connection, VPN, proxy or firewall, then retry.");
    }
    hints.push("Alternative: use the local API (ZOTERO_LOCAL=true) with the Zotero desktop app running.");
  }

  const lines = [headline, ...hints, `Endpoint: ${safeUrl}`];
  const out = new Error(lines.join("\n"));
  out.networkError = true;
  out.code = code;
  out.cause = err;
  return out;
}

// Decision: every read of every tool keeps Zotero's rate limiting — after a
//   'Backoff: <s>' header (on any response) no request for that many
//   seconds, for the whole process; a 429 (too many requests) or 503
//   (maintenance) is retried after 'Retry-After: <s>' or, without it, after
//   1, 2, 4 s; after the 4th attempt the response goes to the caller, which
//   reports it.
// Why: Zotero asks clients to do so (Web API v3, Basics, "Rate Limiting",
//   https://www.zotero.org/support/dev/web_api/v3/basics); ignoring it can
//   lead to stricter throttling or a temporary block. The writes
//   (zotero-write.js) follow the same rule, with the same 4 attempts. The
//   local API doesn't rate-limit and sends none of these headers.
// Alternatives: (a) only report the error (the model retries) — a Backoff on
//   a successful response would go unnoticed; (b) handling it per tool — the
//   same logic many times, and one tool's Backoff wouldn't hold back another.
const RATE_LIMIT_ATTEMPTS = 4;
let backoffUntil = 0; // shared by all requests of this process
let pause = (ms) => new Promise((r) => setTimeout(r, ms));
// For tests: replaces the waiting; returns the previous function.
function setRateLimitPause(fn) {
  const prev = pause;
  pause = fn;
  return prev;
}

// Seconds from a 'Backoff' or 'Retry-After' header, or null when it is
// missing or not a non-negative number.
function headerSeconds(res, name) {
  const v = res && res.headers && typeof res.headers.get === "function" ? res.headers.get(name) : null;
  const n = v === null || v === undefined ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// fetch() for every request to Zotero: with the rate limiting above, and a
// readable error when the server cannot be reached at all. Returns the
// response; after the last attempt a 429/503 response is returned like any
// other, and the caller reports it (buildApiError).
async function zoteroFetch(url, options) {
  for (let attempt = 1; ; attempt++) {
    const wait = backoffUntil - Date.now();
    if (wait > 0) await pause(wait);
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      if (isNetworkError(err)) throw buildNetworkError(url, err);
      throw err;
    }
    const backoff = headerSeconds(res, "Backoff");
    if (backoff !== null) backoffUntil = Math.max(backoffUntil, Date.now() + backoff * 1000);
    if ((res.status === 429 || res.status === 503) && attempt < RATE_LIMIT_ATTEMPTS) {
      const retry = headerSeconds(res, "Retry-After");
      if (res.body && typeof res.body.cancel === "function") await res.body.cancel().catch(() => {}); // free the connection
      await pause(retry !== null ? retry * 1000 : 1000 * 2 ** (attempt - 1));
      continue;
    }
    return res;
  }
}

// Fetch not scoped to any library (key info, group listing).
async function zoteroFetchRaw(path) {
  if (!API_KEY) {
    throw new Error("ZOTERO_API_KEY is required for this operation.");
  }
  const url = `${sources.forKind("libraries").base}${path}`;
  const res = await zoteroFetch(url, {
    headers: { Accept: "application/json", "Zotero-API-Key": API_KEY },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw buildApiError(url, res.status, res.statusText, body);
  }
  return res.json();
}

// Fetch scoped to one specific library (type "users"/"groups"). Returns the
// parsed JSON (with withTotal: {data, total, totalRaw}); the meta of child
// items is evened out (sameMeta). Throws an Error with a `.status` property,
// so callers can tell "not in this library" (404) from real failures (auth,
// network, …).
async function singleFetch(type, id, path, { withTotal = false } = {}) {
  const src = sources.forKind(/\/fulltext(\?|$)/.test(path) ? "fulltext" : "items");
  const url = `${src.base}/${type}/${encodeURIComponent(id)}${path}`;
  const res = await zoteroFetch(url, { headers: sources.headers(src, { Accept: "application/json" }) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw buildApiError(url, res.status, res.statusText, body);
  }
  const data = sameMeta(await res.json());
  if (!withTotal) return data;
  const rawHeader = res.headers && typeof res.headers.get === "function" ? res.headers.get("Total-Results") : null;
  return { data, total: parseTotalResults(res), totalRaw: rawHeader === undefined ? null : rawHeader };
}

// Evens out what the two APIs give for the same item, in place (arrays keep
// their length):
// - meta.numChildren is removed from attachments, notes and annotations: the
//   local API gives them numChildren: 0, the Web API leaves it out, and a
//   child item's child count says nothing useful.
// - data.tags are sorted by code point (stable).
//   Decision: tags in the Web API's order in both modes.
//   Why: the Web API sorts an item's tags by code point ("Digital Twin
//     Platform" before "Digital transformation"); the local API gives them in
//     the order they were added (DarTwin BETJETMN, 1 of 50 search results,
//     2026-12-06; Uwe: "lokal soll genau sortieren wie web").
//   Alternatives: sort only in local mode — the same rule for both is
//     simpler and changes nothing for the Web API; a locale sort — not the
//     Web API's order.
const CHILD_TYPES = new Set(["attachment", "note", "annotation"]);
const byCodePoint = (a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0);
function sameMeta(data) {
  for (const it of Array.isArray(data) ? data : [data]) {
    if (it && it.meta && it.data && CHILD_TYPES.has(it.data.itemType)) delete it.meta.numChildren;
    if (it && it.data && Array.isArray(it.data.tags) && it.data.tags.length > 1) it.data.tags.sort(byCodePoint);
  }
  return data;
}

// Reads Zotero's `Total-Results` header ("the total number of results
// matched by the request", per the Web API docs). Returns null — never a
// guess — if the header is absent or not a non-negative integer; callers
// must then treat the total as unknown. The local API docs don't promise
// this header, so null is an expected outcome there, not an error.
function parseTotalResults(res) {
  const raw = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("Total-Results") : null;
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  return Number(s);
}

// ---------------------------------------------------------------------------
// The trash
//
// Decision: one trash rule for both APIs and every tool — an item counts as
//   in the trash when it is there itself, when its parent is, or (for an
//   annotation) when the parent of its attachment is. Every listing leaves
//   such items out; the children or annotations of a trashed item come back
//   empty with a note; a lookup by key still answers and says so.
// Why: results must not depend on the API. Zotero desktop's local API treats
//   the children of a trashed item as trashed (its trash list holds them:
//   1301 keys for DarTwin), the Web API doesn't (664 keys, only the items
//   trashed themselves, and their children still come back in listings: 627
//   notes and 10 attachments for DarTwin, 2026-11-30). A lookup by key
//   answers on both, so it keeps answering.
// Alternatives: (a) leave each API as it is and document it — different
//   results for the same library, and the Web API hands out PDFs of trashed
//   papers to the assessment; (b) only the assessment jobs follow the rule —
//   the other tools would still differ.
// How: the trash keys come from /items/trash?format=keys — all keys in one
//   request; with If-Modified-Since-Version both APIs answer 304 while
//   nothing changed, so a tool call usually costs one small request. Listings
//   are filtered after all their pages are fetched (not inside singleFetch:
//   the paging loops stop on a short page). Listings don't say how many
//   items they left out: the local API never returns them, so a count would
//   differ between the two modes.
// ---------------------------------------------------------------------------

// Cached trash state per source and library: "<base> groups/6606399" →
// {version, keys: Set, parents: Map attachment → parent, trashedChildren:
// Map parent → count}. Keyed by source: a local API version is no Web API
// version, so one source's version must never go to the other as
// If-Modified-Since-Version (a wrong 304 would keep a wrong trash).
const trashCache = new Map();

// The URL form of a library type: "group"/"user" (as the tools take it) or
// "groups"/"users" (as the URLs need it) → "groups"/"users".
const urlType = (type) => normalizeType(type) || type;

// The library's trash state (see trashCache), refreshed only when the
// library changed (304 otherwise).
// Decision (child counts): in Web mode the trash's attachments and notes are
//   fetched too, with their parents, so that meta.numChildren can be
//   corrected (correctChildCount).
// Why: the Web API's numChildren still counts children trashed on their own
//   (DarTwin 4LR5FVGG: 2, one of them a trashed attachment); the local API's
//   doesn't (1). The Web API's trash lists exactly these children with their
//   parent: one request (8 items for DarTwin; annotations can't be trashed on
//   their own).
// Alternatives: (a) per item, its children with includeTrashed=1, checked
//   against the trash keys — one extra request per shown item; (b) the
//   parents of all trash keys by itemKey — about 14 requests for DarTwin;
//   (c) leave the difference documented.
async function trashOf(type, id) {
  const t = urlType(type);
  const src = sources.forKind("items");
  const cacheKey = `${src.base} ${t}/${id}`;
  const cached = trashCache.get(cacheKey);
  const headers = sources.headers(src);
  if (cached && cached.version) headers["If-Modified-Since-Version"] = cached.version;
  const url = `${src.base}/${t}/${encodeURIComponent(id)}/items/trash?format=keys`;
  const res = await zoteroFetch(url, { headers });
  if (res.status === 304 && cached) return cached;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw buildApiError(url, res.status, res.statusText, body);
  }
  const text = await res.text();
  const version = res.headers && typeof res.headers.get === "function" ? res.headers.get("Last-Modified-Version") : null;
  const entry = { version: version || null, keys: new Set(text.split("\n").map((s) => s.trim()).filter(Boolean)), parents: new Map(), trashedChildren: new Map() };
  if (!src.local) {
    for (let start = 0; ; start += 100) {
      const pageUrl = `${src.base}/${t}/${encodeURIComponent(id)}/items/trash?itemType=${encodeURIComponent("attachment || note")}&format=json&limit=100&start=${start}`;
      const pr = await zoteroFetch(pageUrl, { headers: sources.headers(src, { Accept: "application/json" }) });
      if (!pr.ok) {
        const body = await pr.text().catch(() => "");
        throw buildApiError(pageUrl, pr.status, pr.statusText, body);
      }
      const page = await pr.json();
      for (const it of page) {
        const p = it && it.data && it.data.parentItem;
        if (p) entry.trashedChildren.set(p, (entry.trashedChildren.get(p) || 0) + 1);
      }
      if (page.length < 100) break;
    }
  }
  trashCache.set(cacheKey, entry);
  return entry;
}

// Subtracts the item's children trashed on their own from its
// meta.numChildren (see trashOf; nothing to subtract in local mode). Returns
// the item, with a new meta object when the count changed.
function correctChildCount(trash, item) {
  const n = trash.trashedChildren && item && trash.trashedChildren.get(item.key);
  if (n && item.meta && typeof item.meta.numChildren === "number") item.meta = { ...item.meta, numChildren: Math.max(0, item.meta.numChildren - n) };
  return item;
}

// Makes sure the parents of these attachments are known (trash.parents) —
// needed for annotations, whose parent is an attachment. Unknown ones are
// asked by itemKey, 50 per request (Zotero's limit for itemKey), and kept
// with the trash state until the library changes.
async function attachmentParents(type, id, trash, attachmentKeys) {
  const need = [...new Set(attachmentKeys)].filter((k) => !trash.parents.has(k));
  for (let i = 0; i < need.length; i += 50) {
    const batch = need.slice(i, i + 50);
    const items = await singleFetch(urlType(type), id, `/items?itemKey=${batch.map(encodeURIComponent).join(",")}&itemType=-annotation&format=json&limit=100`);
    for (const it of items) trash.parents.set(it.key, (it.data && it.data.parentItem) || null);
    for (const k of batch) if (!trash.parents.has(k)) trash.parents.set(k, null);
  }
}

// Why an item counts as in the trash: "itself" | "parent" | "attachment's
// parent", or null when it doesn't. Synchronous: for annotations,
// attachmentParents must have run.
function trashReason(trash, item) {
  if (!item) return null;
  const d = item.data || {};
  if (trash.keys.has(item.key) || d.deleted) return "itself";
  if (d.parentItem && trash.keys.has(d.parentItem)) return "parent";
  if (d.itemType === "annotation" && d.parentItem && trash.keys.has(trash.parents.get(d.parentItem))) return "attachment's parent";
  return null;
}

// A listing without the items that count as in the trash, with corrected
// child counts: {kept, inTrash}. inTrash is for tests only (see "Listings
// don't say how many" above). known: items already fetched (e.g. the parent
// of a children listing) — attachments among them and in the list give their
// parents without a request.
async function withoutTrash(type, id, items, known = []) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { kept: list, inTrash: 0 };
  const trash = await trashOf(type, id);
  for (const it of [...known, ...list]) if (it && it.data && it.data.itemType === "attachment") trash.parents.set(it.key, it.data.parentItem || null);
  const annParents = list.filter((it) => it.data && it.data.itemType === "annotation" && it.data.parentItem && !trash.keys.has(it.data.parentItem)).map((it) => it.data.parentItem);
  if (annParents.length) await attachmentParents(type, id, trash, annParents);
  const kept = list.filter((it) => !trashReason(trash, it)).map((it) => correctChildCount(trash, it));
  return { kept, inTrash: list.length - kept.length };
}

// For a lookup by key: the note when the item counts as in the trash, or
// null. Also corrects the item's child count (the item is shown).
// One wording for every reason: the local API's trash list holds the children
// of trashed items too, so "it is there" vs "its parent is there" would read
// differently in the two modes.
async function trashNote(type, id, item) {
  const trash = await trashOf(type, id);
  correctChildCount(trash, item);
  const d = (item && item.data) || {};
  if (d.itemType === "annotation" && d.parentItem) await attachmentParents(type, id, trash, [d.parentItem]);
  const why = trashReason(trash, item);
  if (!why) return null;
  return `⚠️ '${item.key}' counts as in the Zotero trash (it, or the item it belongs to, is there). Listings leave it out.`;
}

// For tests: forgets the cached trash states.
function clearTrashCache() {
  trashCache.clear();
}

// ---------------------------------------------------------------------------
// Library discovery
// ---------------------------------------------------------------------------

// Per source (base URL): Promise<[{ type, id, name }]>. The user library's
// id differs between the APIs (0 locally), so the lists are kept apart.
const librariesPromises = new Map();

// Who owns the API key (= who "added" every item in My Library, since
// personal-library items carry no meta.createdByUser). Filled as a side
// effect of library discovery; stays null in local mode, where there is no
// key to ask about — see resolveAddedBy for how that case is reported.
let keyOwner = null; // { id, username, displayName } | null

// The API key's owner ({id, username, displayName}) or null (see keyOwner).
function getKeyOwner() {
  return keyOwner;
}

// Names of the libraries seen in a library listing, by "<type>/<id>" — so a
// library pinned by its numeric ID is answered with its name without a
// request (resolveLibrary) once any call has listed the libraries.
const knownLibraryNames = new Map();
function rememberLibraries(libs) {
  for (const l of libs) if (l && l.name) knownLibraryNames.set(`${l.type}/${l.id}`, l.name);
  return libs;
}

// The libraries the MCP can read: [{type: "users"|"groups", id, name}] —
// the user library first, then every group. Asked once per process (the
// in-flight promise is shared; a failure is not cached).
async function getAccessibleLibraries() {
  const src = sources.forKind("libraries");
  let cachedLibrariesPromise = librariesPromises.get(src.base) || null;
  if (src.local) {
    // The local API knows the user library as /users/0 and lists the groups
    // under /users/0/groups, as the Web API does under /users/<id>/groups —
    // so both modes list the same libraries (only the user library's id
    // differs: 0 here).
    if (!cachedLibrariesPromise) {
      cachedLibrariesPromise = (async () => {
        const libs = [{ type: "users", id: "0", name: "My Library" }];
        const url = `${src.base}/users/0/groups`;
        const res = await zoteroFetch(url, { headers: { Accept: "application/json" } });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          throw buildApiError(url, res.status, res.statusText, body);
        }
        for (const g of await res.json()) libs.push({ type: "groups", id: String(g.id), name: (g.data && g.data.name) || null });
        return libs;
      })().catch((e) => {
        librariesPromises.delete(src.base);
        throw e;
      });
      librariesPromises.set(src.base, cachedLibrariesPromise);
    }
    return cachedLibrariesPromise.then(rememberLibraries);
  }
  // Cache the in-flight promise, not just the resolved value — if two tool
  // calls race on the very first invocation, both await the same request
  // instead of triggering two redundant discovery round-trips.
  if (!cachedLibrariesPromise) {
    cachedLibrariesPromise = (async () => {
      const keyInfo = await zoteroFetchRaw(`/keys/${API_KEY}`);
      const userId = String(keyInfo.userID);
      keyOwner = {
        id: userId,
        username: typeof keyInfo.username === "string" && keyInfo.username !== "" ? keyInfo.username : null,
        displayName: typeof keyInfo.displayName === "string" && keyInfo.displayName !== "" ? keyInfo.displayName : null,
      };
      const libs = [{ type: "users", id: userId, name: "My Library" }];
      const groups = await zoteroFetchRaw(`/users/${userId}/groups`);
      for (const g of groups) {
        libs.push({ type: "groups", id: String(g.id), name: g.data.name });
      }
      return libs;
    })().catch((e) => {
      // Don't cache a failed lookup — let the next call retry from scratch
      // (e.g. transient network issue) instead of permanently failing.
      librariesPromises.delete(src.base);
      throw e;
    });
    librariesPromises.set(src.base, cachedLibrariesPromise);
  }
  return cachedLibrariesPromise.then(rememberLibraries);
}

// If an explicit library_id is given without a type, figure out its type by
// checking whether it matches a known accessible library; default to "group"
// for an ID we don't recognize (e.g. a group the key can access but that
// isn't owned by the key's own user).
async function inferType(id) {
  const libs = await getAccessibleLibraries();
  const match = libs.find((l) => l.id === String(id));
  return match ? match.type : "groups";
}

// The library a library_id names: {type, id, name}. library_id is an ID or a
// library's name as list_libraries gives it ("DarTwin", "My Library"),
// case-insensitive; library_type narrows the candidates.
// The name comes with it — for a numeric ID with library_type only once the
// libraries were listed in this process (knownLibraryNames), as that case
// makes no request.
//   Decision: a numeric library_id is an ID and resolved exactly as before
//     (with library_type: no request at all; without: the type from the
//     library list, "groups" for an ID not in it — a group the key may read
//     but that list_libraries does not show); anything else is a name: one
//     accessible library must carry it, several are refused with the
//     candidates, none with the accessible libraries listed.
//   Why: the tools passed a name straight into the URL
//     (/groups/DarTwin/items → HTTP 400 "Invalid group ID"); Uwe 2026-12-09:
//     "wenn die bibliothek oder sammlung addressiert wird, muss es eine
//     möglichkeit geben den namen aufzulösen".
//   Alternatives: a separate library_name parameter — two parameters for one
//     thing; prefix match — "Dar" would silently pick DarTwin.
async function resolveLibrary(explicitType, explicitId) {
  const raw = String(explicitId).trim();
  const t = normalizeType(explicitType);
  if (/^\d+$/.test(raw)) {
    const type = t || (await inferType(raw));
    return { type, id: raw, name: knownLibraryNames.get(`${type}/${raw}`) || null };
  }
  const libs = await getAccessibleLibraries();
  const pool = t ? libs.filter((l) => l.type === t) : libs;
  const lower = raw.toLocaleLowerCase();
  const byName = pool.filter((l) => typeof l.name === "string" && l.name.toLocaleLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  const listing = (list) => list.map((l) => `- ${l.name || "(no name)"} (${l.type === "users" ? "user" : "group"}, id ${l.id})`).join("\n");
  if (byName.length > 1) {
    throw new Error(`Library name '${raw}' is ambiguous — ${byName.length} accessible libraries carry it:\n${listing(byName)}\nPass the ID instead.`);
  }
  throw new Error(`No accessible library with the ID or name '${raw}'. Accessible libraries:\n${listing(libs)}\nPass one of these IDs or names (list_libraries).`);
}

// "user"/"group" (as the tools take it) → "users"/"groups" (URL form); anything else → null.
function normalizeType(explicitType) {
  if (explicitType === "user") return "users";
  if (explicitType === "group") return "groups";
  return null;
}

// ---------------------------------------------------------------------------
// Input validation — reject blank/whitespace-only values with a clear error
// instead of silently sending them to the Zotero API or silently changing
// behavior. Two concrete bugs this closes:
//   1. `if (explicitId)` on library_id === "" is falsy in JS, so a caller
//      that means "pin to this library" but passes "" by mistake silently
//      got "search every library" instead — wrong results, no error at all.
//   2. library_type without library_id was documented as invalid ("Requires
//      library_id to also be set") but never actually enforced.
// ---------------------------------------------------------------------------

function isBlank(value) {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

// Throws a clear, parameter-named error on blank input; otherwise returns
// the value (trimmed, if it's a string) so callers use the cleaned value
// rather than one that might carry stray leading/trailing whitespace from
// a copy-paste.
function requireNonBlank(value, paramName) {
  if (isBlank(value)) {
    throw new Error(`'${paramName}' must not be empty.`);
  }
  return typeof value === "string" ? value.trim() : value;
}

// Validates the library_type/library_id pair before any lookup happens.
// A missing library_id (undefined) is fine — it means "search every
// accessible library". A *present but blank* library_id, or a library_type
// given without library_id, are caller mistakes and should fail loudly.
function validateLibraryParams(library_type, library_id) {
  if (library_id !== undefined && isBlank(library_id)) {
    throw new Error(
      "'library_id' was provided but is empty. Omit it entirely to search every " +
        "accessible library, or provide a real ID (see list_libraries)."
    );
  }
  if (!isBlank(library_type) && isBlank(library_id)) {
    throw new Error(
      "'library_type' was provided without 'library_id'. library_type only makes sense " +
        "paired with a specific library_id (see list_libraries) — omit both to search " +
        "every accessible library."
    );
  }
}

// ---------------------------------------------------------------------------
// Single-item fetch: try one explicit library, or all accessible libraries
// in turn until one has the item. Note that item keys are library-specific —
// the same key cannot refer to the "same" item across two libraries. If the
// same publication exists in multiple libraries as separate entries, that's
// a metadata/title match, not a key match — use search_items for that.
// ---------------------------------------------------------------------------

async function fetchAcrossLibraries(path, explicitType, explicitId, { withTotal = false } = {}) {
  validateLibraryParams(explicitType, explicitId);
  if (explicitId) {
    const { type, id: trimmedId, name } = await resolveLibrary(explicitType, explicitId);
    const r = await singleFetch(type, trimmedId, path, { withTotal });
    const library = { type, id: trimmedId, ...(name ? { name } : {}) };
    return withTotal
      ? { data: r.data, total: r.total, totalRaw: r.totalRaw, library }
      : { data: r, library };
  }

  const libs = await getAccessibleLibraries();
  const checked = [];
  for (const lib of libs) {
    try {
      const r = await singleFetch(lib.type, lib.id, path, { withTotal });
      return withTotal ? { data: r.data, total: r.total, totalRaw: r.totalRaw, library: lib } : { data: r, library: lib };
    } catch (e) {
      if (e.status === 404) {
        checked.push(`- ${lib.name} (${lib.type}/${lib.id}): HTTP 404${e.zoteroMessage ? ` — "${e.zoteroMessage}"` : " — not found here"}`);
        continue;
      }
      // Non-404 errors (auth, rate limit, server issues) abort immediately —
      // continuing to the next library would just mask the real problem.
      throw e;
    }
  }
  // status 404 like a pinned library's answer: callers tell "not there" from
  // a failed request by the status alone (resolveFullText)
  throw Object.assign(new Error(
    `Item not found in any accessible library. Checked ${libs.length} ` +
      `librar${libs.length === 1 ? "y" : "ies"}:\n${checked.join("\n")}\n\n` +
      `If you expect this item to exist, verify the item_key is correct (it's ` +
      `case-sensitive and library-specific), or run list_libraries to confirm ` +
      `this API key actually has access to the library it's supposed to be in.`
  ), { status: 404 });
}

// ---------------------------------------------------------------------------
// Search: explicit library = search just that one; otherwise search every
// accessible library and merge, tagging each result with its source.
// ---------------------------------------------------------------------------

async function searchAcrossLibraries(queryString, explicitType, explicitId) {
  validateLibraryParams(explicitType, explicitId);
  if (explicitId) {
    const lib = await resolveLibrary(explicitType, explicitId);
    const { type, id: trimmedId } = lib;
    const { kept } = await withoutTrash(type, trimmedId, await singleFetch(type, trimmedId, `/items?${queryString}`));
    return { items: kept.map((it) => ({ ...it, _library: { type, id: trimmedId, name: lib.name || null } })), errors: [] };
  }

  const libs = await getAccessibleLibraries();
  const results = [];
  const errors = [];
  for (const lib of libs) {
    try {
      const { kept } = await withoutTrash(lib.type, lib.id, await singleFetch(lib.type, lib.id, `/items?${queryString}`));
      for (const it of kept) results.push({ ...it, _library: lib });
    } catch (e) {
      // Record the failure instead of silently discarding it — a 403 (bad or
      // expired key) shouldn't masquerade as "no results found".
      const detail = e.zoteroMessage
        ? `HTTP ${e.status} — "${e.zoteroMessage}"`
        : e.message.split("\n")[0];
      errors.push(`${lib.name} (${lib.type}/${lib.id}): ${detail}`);
    }
  }
  return { items: results, errors };
}

// ---------------------------------------------------------------------------
// Library-wide index coverage audit — addresses the bigger risk directly:
// above explicitly cannot: a document can be missing from search results
// entirely (not just flagged as partial) because the matching text falls
// outside what Zotero indexed. That's invisible on a per-search basis. This
// audit instead walks every indexable attachment (PDF, HTML snapshot, plain text) in a library up front and reports
// completeness for all of them, independent of any particular search query.
//
// Scope is controlled the same way as every other tool here: pin library_id
// to audit just one library, or omit it to audit every accessible one. No
// separate item-count cap — the cost is bounded by how many PDF attachments
// the requested scope actually contains, same as any other library-wide
// operation in this file (e.g. searchAcrossLibraries).
//
// Covers every attachment format Zotero can build a full-text index for —
// not just PDFs. PDFs track completeness via indexedPages/totalPages; other
// text-bearing formats (HTML snapshots, plain text) via indexedChars/
// totalChars. Both matter equally here: a long archived webpage (Snapshot)
// can hit the same character-count indexing limit a long PDF hits the
// page-count limit at — it's just a different metric for the same
// underlying problem. classifyIndexCompleteness already handles both; this
// only had to widen which attachments get looked at in the first place.
// Non-text attachment types (images, media) simply come back with no
// full-text content at all and are correctly classified as "no-index" —
// filtering the content-type allowlist below just keeps the audit from
// wasting calls on attachments that were never going to have text.
// ---------------------------------------------------------------------------

// Shared classification: given the same fields resolveFullText/indexingStatusLine
// use, decide completeness as structured data (rather than a formatted
// message) so both a single-item report and a library-wide audit can use one
// definition of "full" / "partial" / "unknown" / "no-index".
function classifyIndexCompleteness({ content, indexedPages, totalPages, indexedChars, totalChars }) {
  if (!content) return { status: "no-index", pct: null };

  const havePages = typeof totalPages === "number" && typeof indexedPages === "number";
  const haveChars = typeof totalChars === "number" && typeof indexedChars === "number";

  if (havePages) {
    const pct = totalPages > 0 ? Math.round((indexedPages / totalPages) * 100) : 100;
    return { status: indexedPages < totalPages ? "partial" : "full", pct, indexed: indexedPages, total: totalPages, unit: "pages" };
  }
  if (haveChars) {
    const pct = totalChars > 0 ? Math.round((indexedChars / totalChars) * 100) : 100;
    return { status: indexedChars < totalChars ? "partial" : "full", pct, indexed: indexedChars, total: totalChars, unit: "characters" };
  }
  return { status: "unknown-extent", pct: null };
}

// Content types Zotero can build a full-text index for. PDFs use
// indexedPages/totalPages; the others use indexedChars/totalChars. Extend
// this set if another indexable format becomes relevant later — that's the
// only change needed, nothing else in the audit logic depends on which
// specific types are in it.
const INDEXABLE_CONTENT_TYPES = new Set(["application/pdf", "text/html", "text/plain"]);

// Paginates through every "attachment" item in one library (Zotero returns
// at most 100 per page) and keeps only attachments Zotero can actually
// full-text-index (see INDEXABLE_CONTENT_TYPES above) — e.g. linked URLs
// with no stored file, or image/media attachments, are filtered out
// client-side. Filtered client-side rather than via a server-side query
// parameter since Zotero's /items endpoint filtering by contentType isn't
// verified to be supported — safer to over-fetch and filter here than
// assume an unverified query parameter.
async function fetchIndexableAttachments(type, id) {
  const pageSize = 100;
  const found = [];
  let start = 0;
  while (true) {
    const page = await singleFetch(type, id, `/items?itemType=attachment&format=json&limit=${pageSize}&start=${start}`);
    for (const it of page) {
      if (it.data && INDEXABLE_CONTENT_TYPES.has(it.data.contentType)) found.push(it);
    }
    if (page.length < pageSize) break;
    start += pageSize;
  }
  // the trash rule: attachments of trashed items are left out too
  return (await withoutTrash(type, id, found)).kept;
}

// Same "pinned vs. every accessible library" resolution used throughout
// this file (fetchAcrossLibraries, searchAcrossLibraries), extracted here
// since the audit needs the resolved library list itself, not just a fetch
// result within it.
async function resolveTargetLibraries(explicitType, explicitId) {
  validateLibraryParams(explicitType, explicitId);
  if (explicitId) {
    const lib = await resolveLibrary(explicitType, explicitId);
    return [{ type: lib.type, id: lib.id, name: lib.name || null }];
  }
  return getAccessibleLibraries();
}

// ---------------------------------------------------------------------------
// Collections: listing, resolving a key / name / path, and their items.
//   Decision: a collection is named by its key, its name or its path from the
//     top ("Parent/Child"), case-insensitive, in the libraries in scope; a
//     spec that fits several collections is refused with the candidates (path,
//     key, library); with include_subcollections (default true) the items of
//     the whole subtree count, at every depth, each item once.
//   Why: no tool could address a collection by name or list its items
//     (Uwe 2026-12-09); subcollections included by default as Uwe decided the
//     same day ("inkludiere die unterordner als standard").
//   Alternatives: first match wins — a duplicate name would silently give the
//     wrong items; only direct items (the Zotero API's own rule) — Uwe chose
//     the subtree.
// ---------------------------------------------------------------------------

// Every collection of one library: [{key, name, parentCollection, path,
// numItems, numCollections}], numItems/numCollections as Zotero counts them
// (direct items / direct subcollections; null when Zotero gives none).
// Collections in the trash (data.deleted) are left out.
async function fetchCollections(lib) {
  const pageSize = 100;
  const raw = [];
  for (let start = 0; ; start += pageSize) {
    const page = await singleFetch(lib.type, lib.id, `/collections?format=json&limit=${pageSize}&start=${start}`);
    if (!Array.isArray(page)) throw new Error(`Unexpected response from ${lib.type}/${lib.id}/collections: expected a JSON array.`);
    raw.push(...page);
    if (page.length < pageSize) break;
  }
  const list = raw
    .filter((c) => c && c.key && !(c.data && c.data.deleted))
    .map((c) => ({
      key: c.key,
      name: (c.data && c.data.name) || "",
      parentCollection: (c.data && c.data.parentCollection) || null,
      numItems: c.meta && typeof c.meta.numItems === "number" ? c.meta.numItems : null,
      numCollections: c.meta && typeof c.meta.numCollections === "number" ? c.meta.numCollections : null,
    }));
  const byKey = new Map(list.map((c) => [c.key, c]));
  const pathOf = (c, seen) => {
    if (c.path !== undefined) return c.path;
    const parent = c.parentCollection && byKey.get(c.parentCollection);
    c.path = parent && !seen.has(parent.key) ? `${pathOf(parent, seen.add(c.key))}/${c.name}` : c.name;
    return c.path;
  };
  for (const c of list) pathOf(c, new Set());
  return list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// The keys of a collection and of all its subcollections, at every depth
// (the collection itself first).
function collectionSubtree(collections, rootKey) {
  const children = new Map();
  for (const c of collections) {
    if (!c.parentCollection) continue;
    if (!children.has(c.parentCollection)) children.set(c.parentCollection, []);
    children.get(c.parentCollection).push(c.key);
  }
  const out = [];
  const seen = new Set();
  const queue = [rootKey];
  while (queue.length) {
    const k = queue.shift();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    queue.push(...(children.get(k) || []));
  }
  return out;
}

// "A / B" and "a/b" name the same path.
function normalizeCollectionPath(s) {
  return String(s).split("/").map((p) => p.trim().toLocaleLowerCase()).join("/");
}

// The one collection a spec names in the libraries in scope:
// {library, collection, collections (all of that library), keys (the
// collection, plus its subtree with includeSubcollections)}. Throws, with the
// candidates, when none or several fit.
async function resolveCollection(spec, { includeSubcollections = true, library_type, library_id } = {}) {
  const want = requireNonBlank(spec, "collection");
  const libs = await resolveTargetLibraries(library_type, library_id);
  const wantPath = normalizeCollectionPath(want);
  const matches = [];
  const errors = [];
  const perLib = new Map();
  for (const lib of libs) {
    let cols;
    try {
      cols = await fetchCollections(lib);
    } catch (e) {
      if (library_id) throw e;
      errors.push(`${lib.name || `${lib.type}/${lib.id}`}: ${e.zoteroMessage ? `HTTP ${e.status} — "${e.zoteroMessage}"` : e.message.split("\n")[0]}`);
      continue;
    }
    perLib.set(lib, cols);
    for (const c of cols) {
      if (c.key === want || normalizeCollectionPath(c.path) === wantPath || c.name.toLocaleLowerCase() === want.toLocaleLowerCase()) {
        matches.push({ library: lib, collection: c });
      }
    }
  }
  const libLabel = (l) => l.name || `${l.type === "users" ? "user" : "group"} ${l.id}`;
  const failed = errors.length ? `\nNot searched (request failed): ${errors.join("; ")}` : "";
  if (!matches.length) {
    const lower = want.toLocaleLowerCase();
    const similar = [];
    for (const [lib, cols] of perLib) for (const c of cols) if (c.path.toLocaleLowerCase().includes(lower)) similar.push(`- ${c.path} (key ${c.key}, ${libLabel(lib)})`);
    throw new Error(
      `No collection with the key, name or path '${want}' in ${libs.map(libLabel).join(", ")}.` +
        (similar.length ? `\nSimilar:\n${similar.slice(0, 20).join("\n")}` : "") +
        failed +
        "\nlist_collections lists every collection."
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Collection '${want}' is ambiguous — ${matches.length} collections fit:\n` +
        matches.map((m) => `- ${m.collection.path} (key ${m.collection.key}, ${libLabel(m.library)})`).join("\n") +
        "\nPass the key, the full path ('Parent/Child') or library_id." + failed
    );
  }
  const { library, collection } = matches[0];
  const collections = perLib.get(library);
  const keys = includeSubcollections ? collectionSubtree(collections, collection.key) : [collection.key];
  return { library, collection, collections, keys, includeSubcollections };
}

// The items of these collections of one library, each once, without the ones
// that count as in the trash. extraParams: further query parameters (q, qmode,
// tag, itemType, sort, direction). topLevelOnly: /items/top (default) or
// /items. Order: per collection as Zotero gives it, collections in the order
// given.
async function fetchCollectionItems(lib, keys, { extraParams = {}, topLevelOnly = true } = {}) {
  const pageSize = 100;
  const seen = new Map();
  for (const k of keys) {
    for (let start = 0; ; start += pageSize) {
      const params = new URLSearchParams({ ...extraParams, format: "json", limit: String(pageSize), start: String(start) });
      const page = await singleFetch(lib.type, lib.id, `/collections/${encodeURIComponent(k)}/items${topLevelOnly ? "/top" : ""}?${params.toString()}`);
      if (!Array.isArray(page)) throw new Error(`Unexpected response from ${lib.type}/${lib.id}/collections/${k}/items: expected a JSON array.`);
      for (const it of page) if (it && it.key && !seen.has(it.key)) seen.set(it.key, it);
      if (page.length < pageSize) break;
    }
  }
  const { kept } = await withoutTrash(lib.type, lib.id, [...seen.values()]);
  return kept.map((it) => ({ ...it, _library: lib }));
}

// What an answer says about the collection it was limited to.
function collectionRef(scope) {
  return {
    library: libraryRef(scope.library),
    key: scope.collection.key,
    name: scope.collection.name,
    path: scope.collection.path,
    includeSubcollections: scope.includeSubcollections,
    collectionsIncluded: scope.keys.length,
  };
}

// Audits every indexable attachment (PDF, HTML, plain text) in one library,
// one /fulltext request after another (not in parallel), so a long audit
// doesn't burst Zotero's API with requests. A single item-level failure (e.g.
// a transient error on one /fulltext call) is recorded and skipped rather
// than aborting the whole library's audit.
//
// stopAtFirstPartial (default true): the fix for a "partial" finding is
// always the same — raise the full-text indexing limit in Zotero Desktop
// and reindex — regardless of how many more attachments are also affected.
// So once one is found, continuing to check the rest of the library (or
// further libraries) doesn't change what action to take, only how many API
// calls it costs to learn that. Pass stopAtFirstPartial: false for the full
// picture instead (e.g. before a big cleanup pass where you want the
// complete list, not just confirmation that a problem exists).
//
// checkImplausible (default true, costs nothing — the /fulltext answer already
// carries the text): an indexed attachment whose text has few letters or
// almost no common function words is marked `implausible` — "fully indexed"
// but not the document's real text (fonts without Unicode mapping, or a wrong
// font encoding). This is about correctness, the other checks about coverage.
async function auditOneLibrary(lib, { stopAtFirstPartial = true, checkImplausible = true, itemKeys = null } = {}) {
  // itemKeys (a Set of top-level item keys, e.g. a collection's): only their
  // attachments, and attachments that are themselves among them
  const attachments = (await fetchIndexableAttachments(lib.type, lib.id)).filter(
    (a) => !itemKeys || itemKeys.has(a.key) || (a.data && itemKeys.has(a.data.parentItem))
  );
  const results = [];
  for (const att of attachments) {
    const key = att.key;
    const title = (att.data && att.data.title) || key;
    try {
      const data = await singleFetch(lib.type, lib.id, `/items/${encodeURIComponent(key)}/fulltext?format=json`);
      const classified = classifyIndexCompleteness(data || {});
      const entry = { key, title, ...classified };
      if (checkImplausible && data && data.content) {
        const pl = textPlausibility(data.content);
        if (pl.fewLetters || pl.substituted) {
          entry.implausible = { why: pl.fewLetters ? "few letters" : "no function words", letterShare: pl.letterShare, stopwordShare: pl.stopwordShare };
        }
      }
      results.push(entry);
      if (stopAtFirstPartial && classified.status === "partial") {
        return { library: lib, results, stoppedEarly: true, totalAttachments: attachments.length };
      }
    } catch (e) {
      if (e.status === 404) {
        results.push({ key, title, status: "no-index", pct: null });
      } else {
        results.push({ key, title, status: "error", pct: null, error: e.message.split("\n")[0] });
      }
    }
  }
  return { library: lib, results, stoppedEarly: false, totalAttachments: attachments.length };
}

// The index audit over one library or every accessible one:
// {libraries: [auditOneLibrary result], stoppedEarly, librariesSkipped}. With
// stopAtFirstPartial, further libraries are skipped once one has a partial
// finding (the fix is the same).
async function auditIndexCoverage(library_type, library_id, { stopAtFirstPartial = true, checkImplausible = true, scope = null } = {}) {
  // scope: {library, itemKeys: Set} — one library, only these items (a collection)
  const targetLibs = scope ? [scope.library] : await resolveTargetLibraries(library_type, library_id);
  const libraries = [];
  let stoppedEarly = false;
  for (const lib of targetLibs) {
    const libResult = await auditOneLibrary(lib, { stopAtFirstPartial, checkImplausible, itemKeys: scope ? scope.itemKeys : null });
    libraries.push(libResult);
    if (stopAtFirstPartial && libResult.stoppedEarly) {
      stoppedEarly = true;
      break; // the fix is already established — checking further libraries wouldn't change it
    }
  }
  return { libraries, stoppedEarly, librariesSkipped: targetLibs.length - libraries.length };
}

// The index audit as readable text: per library the counts per status, the
// worst-indexed and the implausible attachments, and what to do.
function formatCoverageReport({ libraries, stoppedEarly, librariesSkipped }) {
  const sections = libraries.map(({ library, results, stoppedEarly: libStoppedEarly, totalAttachments }) => {
    const libLabel = library.name || `${library.type}/${library.id}`;
    const full = results.filter((r) => r.status === "full").length;
    const partial = results.filter((r) => r.status === "partial");
    const noIndex = results.filter((r) => r.status === "no-index");
    const unknown = results.filter((r) => r.status === "unknown-extent").length;
    const errors = results.filter((r) => r.status === "error").length;
    const implausible = results.filter((r) => r.implausible);

    const lines = [`## ${libLabel}`];
    if (libStoppedEarly) {
      lines.push(
        `⏹ Stopped early: found a partial index after checking ${results.length} of ${totalAttachments} ` +
          `indexable attachment(s) — the rest weren't checked, since the fix is the same either way.`
      );
    } else {
      lines.push(`Indexable attachments checked: ${results.length}`);
    }
    lines.push(
      `  ✔ Fully indexed: ${full}`,
      `  ⚠ Partially indexed: ${partial.length}`,
      `  · No full-text index at all: ${noIndex.length}`,
      `  ? Unknown extent (Zotero reported no indexedPages/totalPages): ${unknown}`
    );
    if (implausible.length > 0) lines.push(`  ⚠ Indexed, but the text is not the document's real text: ${implausible.length}`);
    if (errors > 0) lines.push(`  ✘ Errors while checking: ${errors}`);

    if (partial.length > 0) {
      const sorted = [...partial].sort((a, b) => (a.pct ?? 0) - (b.pct ?? 0));
      const shownCap = 20;
      const shown = sorted.slice(0, shownCap);
      lines.push("", "Worst-indexed items:");
      for (const r of shown) {
        lines.push(`  - ${r.pct}% (${r.indexed}/${r.total} ${r.unit}) — ${r.title} (${r.key})`);
      }
      if (sorted.length > shown.length) {
        lines.push(`  ...and ${sorted.length - shown.length} more partially-indexed item(s) not shown.`);
      }
    }

    if (implausible.length > 0) {
      const shownCap = 20;
      const shown = implausible.slice(0, shownCap);
      lines.push(
        "",
        "Indexed, but implausible text (fonts without Unicode mapping or a wrong font encoding — a search can miss " +
          "text that is in the document; check with item_fulltext and a page image, fix the PDF):"
      );
      for (const r of shown) {
        const share = (x) => `${Math.round(x * 1000) / 10}%`;
        const why = r.implausible.why === "few letters" ? `only ${share(r.implausible.letterShare)} letters` : `only ${share(r.implausible.stopwordShare)} function words`;
        lines.push(`  - ${why} — ${r.title} (${r.key})`);
      }
      if (implausible.length > shown.length) lines.push(`  ...and ${implausible.length - shown.length} more not shown.`);
    }

    if (noIndex.length > 0) {
      const shownCap = 20;
      const shown = noIndex.slice(0, shownCap);
      lines.push("", "No full-text index at all:");
      for (const r of shown) {
        lines.push(`  - ${r.title} (${r.key})`);
      }
      if (noIndex.length > shown.length) {
        lines.push(`  ...and ${noIndex.length - shown.length} more not shown.`);
      }
    }
    return lines.join("\n");
  });

  let text = sections.join("\n\n");
  if (stoppedEarly) {
    text +=
      `\n\n---\nFix: raise the full-text indexing limit in Zotero Desktop (Edit > Preferences > ` +
      `Advanced > Search) and reindex the affected item(s).` +
      (librariesSkipped > 0
        ? ` ${librariesSkipped} further librar${librariesSkipped === 1 ? "y was" : "ies were"} not ` +
          `checked, since a fix-worthy issue was already found — pass stop_at_first_partial: false ` +
          `for the complete picture across everything instead.`
        : "");
  }
  return text;
}

// ---------------------------------------------------------------------------
// Case 1: items with NO attachment at all — the most basic full-text-search
// blind spot, and the cheapest to check: Zotero's /items/top listing already
// includes meta.numChildren per item (confirmed in Zotero's own API v3 docs),
// so most items need zero extra requests. Only items with numChildren > 0
// need a follow-up get_children check, since numChildren counts notes too —
// an item could have a note but genuinely no attached file. Never stops
// early: a missing attachment doesn't have the "same fix regardless of how
// many more" property partial-index findings do, and the check is cheap
// enough that exhaustive is the reasonable default anyway.
// ---------------------------------------------------------------------------

async function findItemsWithoutAttachmentsInLibrary(lib, itemKeys = null) {
  const pageSize = 100;
  const noAttachment = [];
  let start = 0;
  // child counts without children trashed on their own (correctChildCount)
  const trash = await trashOf(lib.type, lib.id);
  while (true) {
    const page = await singleFetch(lib.type, lib.id, `/items/top?format=json&limit=${pageSize}&start=${start}`);
    for (const raw of page) {
      const it = correctChildCount(trash, raw);
      if (itemKeys && !itemKeys.has(it.key)) continue;
      if (!it.data || it.data.itemType === "attachment" || it.data.itemType === "note") continue;
      const numChildren = (it.meta && it.meta.numChildren) || 0;
      const title = it.data.title || "(untitled)";
      if (numChildren === 0) {
        noAttachment.push({ key: it.key, title });
        continue;
      }
      // numChildren > 0 could be all notes, no actual file — only these
      // ambiguous cases need the extra per-item request.
      const children = await singleFetch(lib.type, lib.id, `/items/${encodeURIComponent(it.key)}/children?format=json&limit=100`);
      const hasAttachment = children.some((c) => c.data && c.data.itemType === "attachment");
      if (!hasAttachment) noAttachment.push({ key: it.key, title });
    }
    if (page.length < pageSize) break;
    start += pageSize;
  }
  return noAttachment;
}

// Items without any attachment, per library: [{library, items: [{key, title}]}].
async function findItemsWithoutAttachments(library_type, library_id, scope = null) {
  const targetLibs = scope ? [scope.library] : await resolveTargetLibraries(library_type, library_id);
  const libraries = [];
  for (const lib of targetLibs) {
    libraries.push({ library: lib, items: await findItemsWithoutAttachmentsInLibrary(lib, scope ? scope.itemKeys : null) });
  }
  return libraries;
}

// ---------------------------------------------------------------------------
// Cases 2 & 3 combined: auditIndexCoverage's single scan already classifies
// every indexable attachment as full / partial / no-index / unknown in one
// pass, so "case 2" and "case 3" were never actually separate calls — they're
// the same data. Rather than two async functions that would each redundantly
// re-run the whole scan if both were used together, these are plain
// synchronous filters over a result you already fetched once.
// ---------------------------------------------------------------------------

function filterUnindexed(auditResult) {
  return auditResult.libraries.map(({ library, results }) => ({
    library,
    items: results.filter((r) => r.status === "no-index"),
  }));
}

// The partially indexed attachments of an audit result, per library.
function filterPartiallyIndexed(auditResult) {
  return auditResult.libraries.map(({ library, results }) => ({
    library,
    items: results.filter((r) => r.status === "partial"),
  }));
}

// ---------------------------------------------------------------------------
// The wrapper: combines all three cases into one report. All three included
// by default — explicitly opt OUT per case, rather than opting in, since
// the whole point is that skipping any of them silently is what created the
// blind spots in the first place (no-attachment and no-index are both
// "search will just find nothing here," which is easy to mistake for "there
// was nothing to find").
//
// Cost-wise: case 1 is its own cheap pass (mostly free, per findItemsWithoutAttachments
// above). Cases 2+3 are ONE scan (auditIndexCoverage) — there was never a
// separate call to make for "just case 2" or "just case 3" in the first
// place, only different filters over the same result (see filterUnindexed /
// filterPartiallyIndexed above).
// ---------------------------------------------------------------------------

async function auditLibraryCompleteness(
  library_type,
  library_id,
  { checkNoAttachment = true, checkNoIndex = true, checkPartial = true, checkImplausible = true, stopAtFirstPartial = true, scope = null } = {}
) {
  const result = { noAttachment: null, indexAudit: null };
  if (checkNoAttachment) {
    result.noAttachment = await findItemsWithoutAttachments(library_type, library_id, scope);
  }
  if (checkNoIndex || checkPartial || checkImplausible) {
    result.indexAudit = await auditIndexCoverage(library_type, library_id, { stopAtFirstPartial, checkImplausible, scope });
  }
  return result;
}

// The completeness audit as readable text: items without attachment, then the
// index audit (filtered by checkNoIndex / checkPartial for display only).
function formatCompletenessReport({ noAttachment, indexAudit }, { checkNoIndex = true, checkPartial = true } = {}) {
  const sections = [];

  if (noAttachment) {
    const parts = noAttachment.map(({ library, items }) => {
      const libLabel = library.name || `${library.type}/${library.id}`;
      const lines = [`### ${libLabel}`, `Items with no attachment at all: ${items.length}`];
      if (items.length > 0) {
        const shown = items.slice(0, 20);
        for (const it of shown) lines.push(`  - ${it.title} (${it.key})`);
        if (items.length > shown.length) lines.push(`  ...and ${items.length - shown.length} more not shown.`);
      }
      return lines.join("\n");
    });
    sections.push(["## Case 1 — No attachment at all (invisible to any full-text search)", ...parts].join("\n\n"));
  }

  if (indexAudit) {
    // Reuse the existing per-library breakdown, but let checkNoIndex/checkPartial
    // control which pieces actually get displayed — the scan itself already
    // produced both, so this is purely a display filter, not a re-check.
    const filtered = {
      ...indexAudit,
      libraries: indexAudit.libraries.map((libResult) => ({
        ...libResult,
        results: libResult.results.filter((r) => {
          if (r.status === "no-index") return checkNoIndex;
          if (r.status === "partial") return checkPartial;
          return true;
        }),
      })),
    };
    sections.push(["## Case 2–4 — Attachments that exist but aren't (fully or correctly) indexed", formatCoverageReport(filtered)].join("\n\n"));
  }

  return sections.join("\n\n---\n\n");
}

// A 404 on /fulltext is ambiguous by itself: it can mean "item not in this
// library" OR "item exists but has no full-text index there". This function
// disambiguates with a follow-up existence check on /items/<key> instead of
// guessing, and returns a structured result the tool handler formats.
// Decision: only a 404 means "no index" / "not found"; any other failure
//   (403, 429/503 after the retries, 5xx, network) is thrown as the error it
//   is.
// Why: every failure used to be read as a 404 — a server error showed up as
//   "no full-text index (HTTP 404)", and if the existence check failed too,
//   as "Confirmed: … does not exist".
// Alternatives: a status "error" in the result — the callers would each
//   have to remember to check it; a thrown error already reaches the user.
// ---------------------------------------------------------------------------

async function resolveFullText(item_key, library_type, library_id) {
  const key = requireNonBlank(item_key, "item_key");
  try {
    const { data, library } = await fetchAcrossLibraries(
      `/items/${encodeURIComponent(key)}/fulltext?format=json`,
      library_type,
      library_id
    );
    if (!data || !data.content) {
      return { status: "no-index", library };
    }
    return {
      status: "content",
      library,
      // the local API keeps a form feed between pages, the Web API gives a
      // space there: a space in both modes
      content: String(data.content).replace(/\f/g, " "),
      // Zotero reports how much of the source was actually indexed vs. how
      // much exists in total: indexedPages/totalPages for PDFs,
      // indexedChars/totalChars for text-based formats. Carrying these
      // through lets formatFullTextResult warn when content is a partial
      // excerpt rather than the complete document.
      indexedPages: data.indexedPages,
      totalPages: data.totalPages,
      indexedChars: data.indexedChars,
      totalChars: data.totalChars,
    };
  } catch (e) {
    if (e.status !== 404) throw e;
    try {
      const { library } = await fetchAcrossLibraries(`/items/${encodeURIComponent(key)}?format=json`, library_type, library_id);
      return { status: "exists-no-index", library };
    } catch (e2) {
      if (e2.status !== 404) throw e2;
      return { status: "not-found", detail: e2.message };
    }
  }
}

// Always returns a status line describing how much of the source Zotero
// actually indexed — not just when it detects a shortfall. This matters
// because the API doesn't always include indexedPages/totalPages or
// indexedChars/totalChars at all (observed live on NASA/SP-2016-6105-SUPPL
// Vol. 1 — a ~380+ page document that returned only 248,610 characters,
// cut off mid-sentence, with no indexing fields in the response). Staying
// silent in that case would look identical to "verified complete", which
// is worse than not knowing. Three outcomes:
//   1. indexed < total            -> ⚠️ explicit partial-index warning
//   2. indexed === total          -> ℹ️ confirms it really is complete
//   3. no indexing fields at all  -> ℹ️ flags that completeness is UNKNOWN,
//                                     so a long, abruptly-ending result
//                                     isn't mistaken for a full document
function indexingStatusLine({ indexedPages, totalPages, indexedChars, totalChars }) {
  const havePages = typeof totalPages === "number" && typeof indexedPages === "number";
  const haveChars = typeof totalChars === "number" && typeof indexedChars === "number";

  if (havePages) {
    if (indexedPages < totalPages) {
      return (
        `⚠️ Partial index: Zotero indexed only ${indexedPages} of ${totalPages} pages. ` +
        `The text below is an excerpt, not the complete document — most likely because it ` +
        `exceeds the full-text indexing limit configured in Zotero Desktop ` +
        `(Edit > Preferences > Advanced > Search).`
      );
    }
    return `ℹ️ Fully indexed: ${indexedPages} of ${totalPages} pages.`;
  }
  if (haveChars) {
    if (indexedChars < totalChars) {
      return (
        `⚠️ Partial index: Zotero indexed only ${indexedChars} of ${totalChars} characters. ` +
        `The text below is an excerpt, not the complete document — most likely because it ` +
        `exceeds the full-text indexing limit configured in Zotero Desktop ` +
        `(Edit > Preferences > Advanced > Search).`
      );
    }
    return `ℹ️ Fully indexed: ${indexedChars} of ${totalChars} characters.`;
  }
  return (
    `ℹ️ Zotero's API did not report indexing extent for this item (no indexedPages/totalPages ` +
    `or indexedChars/totalChars in the response) — completeness cannot be verified from metadata. ` +
    `If this is a long document and the text below ends abruptly, treat it as a possible partial ` +
    `excerpt rather than the complete document.`
  );
}

// resolveFullText's result as the text the tool returns: the indexing status
// line (and a warning when the text isn't real language) before the text, or
// an explanation when there is no index or no such item.
function formatFullTextResult(result, item_key) {
  const libLabel = (lib) => lib.name || `${lib.type}/${lib.id}`;
  switch (result.status) {
    case "content": {
      const status = indexingStatusLine(result);
      // "Fully indexed" counts processed pages, not readable text: a garbled
      // index must not open with a reassuring line, so its warning comes first.
      const warnings = plausibilityNotes(textPlausibility(result.content));
      if (warnings.length) {
        return (
          `${warnings.join("\n")}\n${status}\n` +
          `ℹ️ Pass 'query' or 'outline' (or the parent item's key) to read the original file instead: fonts that give only ` +
          `glyph ids are decoded there where that is unambiguous, and the notes say what could not be read.\n\n${result.content}`
        );
      }
      return `${status}\n\n${result.content}`;
    }
    case "no-index":
      return (
        `Item found in library "${libLabel(result.library)}", but Zotero has no full-text ` +
        `index for it (empty response from /fulltext). This can happen if the file hasn't ` +
        `finished indexing yet, or if it's a link attachment rather than a stored file.`
      );
    case "exists-no-index":
      return (
        `Item exists in library "${libLabel(result.library)}", but Zotero has no full-text ` +
        `index for it there (HTTP 404 on the /fulltext endpoint specifically). This is common ` +
        `for link/URL attachments, or files Zotero hasn't finished indexing yet.`
      );
    case "not-found":
      return (
        `Confirmed: item_key '${item_key}' does not exist in any accessible library ` +
        `(checked both /fulltext and /items directly).\n\n${result.detail}`
      );
  }
}

// ---------------------------------------------------------------------------
// Annotations: count first, then fetch exactly what's needed.
//
// The Web API returns at most 100 objects per request, so a PDF with more
// annotations needs several requests. There is ONE number that decides how
// many annotations are fetched — the target:
//   - Zotero's Total-Results header, if the count request returns a usable one;
//   - otherwise `max_annotations` (default 500), a safety cap so a missing
//     header can never turn into an endless fetch.
// The loop is bounded by the target and also stops on an empty page or a
// page without annotations, so it can never spin.
// ---------------------------------------------------------------------------

const ANNOTATION_PAGE_SIZE = 100;
const DEFAULT_MAX_ANNOTATIONS = 500;

// An optional non-negative whole-number parameter: dflt when missing, the
// value when valid, else an error naming the parameter.
function resolveNonNegativeInt(value, paramName, dflt) {
  if (value === undefined) return dflt;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`'${paramName}' must be a non-negative integer if provided (got: ${value}).`);
  }
  return value;
}

// Result shape (all fields always present):
//   library, start, fetches, annotations
//   countSource        "header" | "none"
//   headerIssue        null | "missing" | "invalid" | "not-an-annotation-count"
//   headerRaw          the raw Total-Results value (for the report), or null
//   total              annotation count from Zotero, or null if not usable
//   target             how many annotations this call aimed to fetch
//   stopReason         "complete" | "cap" | "empty-page" | "page-without-annotations"
//   nextStart          offset to continue from (only for "cap"), else null
//   ignoredNonAnnotations  children returned despite itemType=annotation
//   complete           true only if every annotation that exists was fetched
async function fetchAllAnnotations(
  attachmentKey,
  library_type,
  library_id,
  { start = 0, maxAnnotations = DEFAULT_MAX_ANNOTATIONS } = {}
) {
  const key = requireNonBlank(attachmentKey, "attachment_key");
  if (!Number.isInteger(maxAnnotations) || maxAnnotations < 1) {
    throw new Error(`'max_annotations' must be a positive integer (got: ${maxAnnotations}).`);
  }
  // Stable order across pages (default sort is dateModified, which can shift
  // between requests if someone edits an annotation mid-fetch).
  const base = `/items/${encodeURIComponent(key)}/children?itemType=annotation&format=json&sort=dateAdded&direction=asc`;
  const isAnnotation = (it) => it && it.data && it.data.itemType === "annotation";

  // Step 1: count. Also resolves which library the attachment lives in.
  const countRes = await fetchAcrossLibraries(`${base}&limit=1`, library_type, library_id, { withTotal: true });
  const { library } = countRes;
  const headerRaw = countRes.totalRaw ?? null;
  let total = countRes.total;
  let headerIssue = null;
  if (headerRaw === null) headerIssue = "missing";
  else if (total === null) headerIssue = "invalid";
  // Plausibility check on the count itself: the one sample item must be an
  // annotation. If it isn't, Zotero ignored itemType=annotation and the header
  // counts ALL children (notes, attachments, ...) — not usable as a count.
  const sample = Array.isArray(countRes.data) ? countRes.data : [];
  if (total !== null && sample.length > 0 && !isAnnotation(sample[0])) {
    headerIssue = "not-an-annotation-count";
    total = null;
  }
  const countSource = total !== null ? "header" : "none";

  // Step 2: one target, one bounded loop.
  const target = countSource === "header" ? Math.max(total - start, 0) : maxAnnotations;
  const pageSize = sources.forKind("items").local ? Math.max(target, 1) : ANNOTATION_PAGE_SIZE; // local API has no max limit

  const annotations = [];
  let fetches = 0;
  let ignoredNonAnnotations = 0;
  let requested = 0; // positions requested so far, relative to `start`
  let stopReason = null;
  let lastPageFull = false;

  while (requested < target) {
    const limit = Math.min(pageSize, target - requested);
    const page = await singleFetch(library.type, library.id, `${base}&limit=${limit}&start=${start + requested}`);
    fetches++;
    requested += limit;
    if (!Array.isArray(page)) throw new Error("Unexpected response from Zotero: expected a JSON array of child items.");
    let found = 0;
    for (const it of page) {
      if (isAnnotation(it)) { annotations.push(it); found++; } else ignoredNonAnnotations++;
    }
    // Per-page checks: stop instead of paging on through nothing useful.
    if (page.length === 0) { stopReason = countSource === "header" ? "empty-page" : "complete"; break; }
    if (found === 0) { stopReason = "page-without-annotations"; break; }
    lastPageFull = page.length >= limit;
    if (!lastPageFull) { stopReason = countSource === "header" && requested < target ? "empty-page" : "complete"; break; }
  }
  if (stopReason === null) {
    // Target reached. With a header that's the end; without one, a full last
    // page means more may exist beyond the safety cap.
    stopReason = countSource === "none" && lastPageFull ? "cap" : "complete";
  }

  const complete =
    stopReason === "complete" && (countSource === "none" || annotations.length === target);
  return {
    library, start, fetches, annotations, countSource, headerIssue, headerRaw, total, target,
    ignoredNonAnnotations,
    stopReason: stopReason === "complete" && !complete ? "mismatch" : stopReason,
    nextStart: stopReason === "cap" ? start + requested : null,
    complete,
  };
}

// The annotation's physical page in the PDF, 0-based, from
// data.annotationPosition.pageIndex. annotationPosition is stored as a JSON
// string (Zotero's annotations.js does `JSON.parse(item.annotationPosition)`);
// an already-parsed object is accepted too. Returns null — never a guess — if
// it's missing, unparseable, or not a non-negative integer.
function annotationPositionIndex(data) {
  let pos = data && data.annotationPosition;
  if (typeof pos === "string") {
    try { pos = JSON.parse(pos); } catch { return null; }
  }
  const idx = pos && typeof pos === "object" ? pos.pageIndex : undefined;
  return Number.isInteger(idx) && idx >= 0 ? idx : null;
}

// Status block shown above the annotations: a headline, then an ℹ️ line only
// when the count header wasn't usable, then a question only when continuing
// makes sense.
function annotationFetchStatus(r, attachmentKey = null) {
  const n = r.annotations.length;
  const lines = [];

  switch (r.stopReason) {
    case "complete":
      lines.push(
        r.countSource === "header"
          ? `✅ Complete: ${n} of ${r.total} annotations fetched.`
          : `✅ Complete: ${n} annotations fetched, end reached.`
      );
      break;
    case "cap":
      lines.push(`⚠️ INCOMPLETE: ${n} annotations fetched. More may exist.`);
      break;
    case "page-without-annotations":
      lines.push(
        `⚠️ INCOMPLETE: stopped after ${n} annotations — Zotero returned a page without annotations, ` +
          `the annotation filter was not applied.`
      );
      break;
    default: // "empty-page" / "mismatch"
      lines.push(
        `⚠️ INCOMPLETE: Zotero reported ${r.total}, fetched ${n} — the attachment probably changed; run again.`
      );
  }

  const stopped = r.stopReason === "cap" ? "fetching stopped at safety cap" : "total counted by paging";
  if (r.headerIssue === "missing") {
    lines.push(`ℹ️ No Total-Results header from Zotero, ${stopped}.`);
  } else if (r.headerIssue === "invalid") {
    lines.push(`ℹ️ Total-Results header from Zotero is not a number ('${r.headerRaw}'), ${stopped}.`);
  } else if (r.headerIssue === "not-an-annotation-count") {
    lines.push(`ℹ️ Total-Results from Zotero counts all child items, not annotations — ignored, ${stopped}.`);
  }

  if (r.ignoredNonAnnotations > 0 && r.stopReason !== "page-without-annotations") {
    lines.push(`ℹ️ ${r.ignoredNonAnnotations} non-annotation child items were skipped.`);
  }

  if (r.stopReason === "cap") {
    const k = attachmentKey ? `attachment_key='${attachmentKey}', ` : "";
    lines.push(
      `❓ Ask the user: continue fetching — ${DEFAULT_MAX_ANNOTATIONS} more (default) or how many?\n` +
        `  → get_annotations(${k}start=${r.nextStart}, max_annotations=<n, omit for ${DEFAULT_MAX_ANNOTATIONS}>)`
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Original attachment files for item_fulltext: download, cache, analyse.
//
// The file comes from Zotero's /file endpoint. Zotero answers with a redirect
// to its file storage; that second request is made WITHOUT the API key (the
// key is only ever sent to Zotero's API). Files are cached by their MD5 in
// CACHE_DIR, analysed documents are kept in memory for the last few files.
// Any failure falls back to Zotero's text index, and the reason is reported.
// ---------------------------------------------------------------------------

const CACHE_DIR = process.env.ZOTERO_MCP_CACHE || join(dirname(fileURLToPath(import.meta.url)), "cache");
const PARSED_CACHE_SIZE = 3;
const parsedCache = new Map();

// Keeps a parsed document in the in-memory cache (the most recent
// PARSED_CACHE_SIZE; the oldest is dropped and its PDF handle closed).
function rememberParsed(key, entry) {
  parsedCache.delete(key);
  parsedCache.set(key, entry);
  while (parsedCache.size > PARSED_CACHE_SIZE) {
    const [oldKey, old] = parsedCache.entries().next().value;
    parsedCache.delete(oldKey);
    if (old.handle) Promise.resolve(closePdf(old.handle)).catch(() => {});
  }
}

// Analysed PDFs are also kept on disk (CACHE_DIR/<md5>.a<analysis fingerprint>.json),
// so a file is analysed once, not again after every restart; an analysis with
// another result (another fingerprint, see analysis-fingerprint.js) starts
// afresh. Used by item_fulltext only — the text-layer assessment never reads it. Only for files whose bytes match Zotero's MD5. The
// file is written under a temporary name and then renamed, so a reader never
// sees half a file; any failure just means no disk cache.
const analysisFile = (md5, fp) => join(CACHE_DIR, `${md5}.a${fp}.json`);
// The cached analysis of a file (by MD5 and analysis fingerprint), or null.
function readAnalysis(md5, fp) {
  try {
    const f = analysisFile(md5, fp);
    if (!existsSync(f)) return null;
    const doc = JSON.parse(readFileSync(f, "utf8"));
    return doc && Array.isArray(doc.blocks) ? doc : null;
  } catch {
    return null;
  }
}
// Caches a file's analysis on disk (atomically; a failure only means no cache).
function writeAnalysis(md5, fp, doc) {
  const f = analysisFile(md5, fp);
  const tmp = `${f}.${process.pid}.tmp`;
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(tmp, JSON.stringify(doc));
    renameSync(tmp, f);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
  }
}

// The first line of an error's message.
const firstLine = (e) => String((e && e.message) || e).split("\n")[0];

// An attachment's stored file: {item, library, bytes, notes} or {item,
// library, unavailable: reason} (a link to a web page, or no stored file).
// Downloaded from Zotero (the local API answers with a file: URL into local
// storage); with cache, kept under its MD5 in CACHE_DIR. A downloaded file
// whose MD5 differs from Zotero's gets a warning note.
async function fetchAttachmentFile(attachmentKey, library_type, library_id, { cache = true } = {}) {
  const key = requireNonBlank(attachmentKey, "attachment_key");
  const { data: item, library } = await fetchAcrossLibraries(`/items/${encodeURIComponent(key)}?format=json`, library_type, library_id);
  const d = item.data || {};
  if (d.itemType !== "attachment") {
    throw new Error(`'${key}' is a ${d.itemType}, not an attachment — use get_children to find its attachment key.`);
  }
  if (d.linkMode === "linked_url") {
    return { item, library, unavailable: "the attachment is only a link to a web page, there is no stored file" };
  }
  const ext = d.contentType === "application/pdf" ? "pdf" : /html/i.test(d.contentType || "") ? "html" : "bin";
  const cacheFile = cache && d.md5 ? join(CACHE_DIR, `${d.md5}.${ext}`) : null;
  if (cacheFile && existsSync(cacheFile)) return { item, library, bytes: readFileSync(cacheFile), notes: [] };

  const src = sources.forKind("file");
  const url = `${src.base}/${library.type}/${encodeURIComponent(library.id)}/items/${encodeURIComponent(key)}/file`;
  const res = await zoteroFetch(url, { headers: sources.headers(src), redirect: "manual" });
  let bytes;
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) throw new Error(`Zotero redirected the download of '${key}' without a target.`);
    if (loc.startsWith("file:")) {
      bytes = readFileSync(fileURLToPath(loc));
    } else {
      const r2 = await zoteroFetch(loc); // file storage — no API key here
      if (!r2.ok) throw new Error(`Downloading the file of '${key}' failed: HTTP ${r2.status} from the file storage.`);
      bytes = Buffer.from(await r2.arrayBuffer());
    }
  } else if (res.ok) {
    bytes = Buffer.from(await res.arrayBuffer());
  } else if (res.status === 404) {
    return { item, library, unavailable: "Zotero has no stored file for this attachment (e.g. a linked local file, or not synced)" };
  } else {
    const body = await res.text().catch(() => "");
    throw buildApiError(url, res.status, res.statusText, body);
  }

  const notes = [];
  const md5 = createHash("md5").update(bytes).digest("hex");
  const zipped = isZip(bytes);
  if (d.md5 && md5 !== d.md5 && !zipped) notes.push(`⚠️ The downloaded file's MD5 (${md5}) differs from Zotero's (${d.md5}).`);
  if (cacheFile && (md5 === d.md5 || zipped)) {
    try {
      mkdirSync(CACHE_DIR, { recursive: true });
      writeFileSync(cacheFile, bytes);
    } catch {
      // cache is an optimisation only
    }
  }
  return { item, library, bytes, notes };
}

// The analysed document for an attachment. source: "auto" (file if possible,
// else Zotero's index), "file" (file or error), "index" (index only).
async function loadDocument(attachmentKey, library_type, library_id, { source = "auto" } = {}) {
  const key = requireNonBlank(attachmentKey, "attachment_key");
  const notes = [];
  if (source !== "index") {
    let file = null;
    try {
      file = await fetchAttachmentFile(key, library_type, library_id);
    } catch (e) {
      if (source === "file") throw e;
      notes.push(`ℹ️ Original file not available (${firstLine(e)}) — using Zotero's text index.`);
    }
    if (file && file.unavailable) {
      if (source === "file") throw new Error(`No original file: ${file.unavailable}.`);
      notes.push(`ℹ️ No original file: ${file.unavailable} — using Zotero's text index.`);
      file = null;
    }
    if (file) {
      notes.push(...file.notes);
      const d = file.item.data || {};
      const cacheKey = `${file.library.type}/${file.library.id}/${key}/${d.md5 || ""}`;
      const cached = parsedCache.get(cacheKey);
      if (cached) return { ...cached, notes: [...notes, ...(cached.parseNotes || [])] };
      try {
        let doc;
        let handle = null;
        const isPdf = d.contentType === "application/pdf" || file.bytes.subarray(0, 5).toString("latin1") === "%PDF-";
        if (isPdf) {
          const md5 = d.md5 && createHash("md5").update(file.bytes).digest("hex") === d.md5 ? d.md5 : null;
          const fp = md5 ? await analysisFingerprint().catch(() => null) : null;
          const stored = md5 && fp ? readAnalysis(md5, fp) : null;
          if (stored) {
            doc = stored;
            handle = await openPdfDocument(file.bytes);
          } else {
            const r = await readPdf(file.bytes);
            doc = buildPdfDocument(r.pages, { tagged: r.tagged, pageLabels: r.pageLabels });
            handle = r.handle;
            if (md5 && fp && doc.blocks.length) writeAnalysis(md5, fp, doc);
          }
          // Text quality first: an undecodable text layer explains the layout
          // warnings that may follow. Zotero's index is a second, independent
          // extractor — if it is garbled too, the defect is in the PDF.
          notes.push(...(doc.qualityNotes || []));
          const tq = doc.textQuality;
          if (tq && tq.unusablePages && tq.unusablePages.length) {
            const idx = await resolveFullText(key, library_type, library_id).catch(() => null);
            if (idx && idx.status === "content" && String(idx.content || "").trim()) {
              const pl = textPlausibility(idx.content);
              const share = (x) => `${Math.round(x * 1000) / 10}%`;
              notes.push(
                pl.fewLetters || pl.substituted
                  ? `ℹ️ Zotero's index agrees: ${pl.fewLetters ? `only ${share(pl.letterShare)} of its non-space characters are letters` : `only ${share(pl.stopwordShare)} of its words are common function words`} — the defect is in the PDF, not in this analysis.`
                  : `ℹ️ Zotero's index has readable text (${share(pl.letterShare)} letters, ${share(pl.stopwordShare)} function words) — it may come from OCR or another extractor; try source 'index' and check quotes against the page image.`
              );
            }
          }
          const diag = doc.diagnostics || [];
          notes.push(...diag.slice(0, 3));
          if (diag.length > 3) notes.push(`⚠️ Layout check: ${diag.length - 3} more pages with the same warning (${diag.slice(3).map((d) => (d.match(/(\d+)\. page of the file/) || [])[1]).filter(Boolean).join(", ")}. page of the file).`);
          if (doc.blocks.length === 0) {
            // No paragraph from the file: compare with Zotero's index before
            // telling the user anything about a missing text layer.
            const idx = await resolveFullText(key, library_type, library_id).catch(() => null);
            const indexHasText = Boolean(idx && idx.status === "content" && String(idx.content || "").trim());
            if (doc.textRuns > 0) notes.push(`⚠️ Contradiction: the PDF has a text layer but no paragraph came out of the layout analysis${indexHasText ? "; Zotero's index has the text" : ""}.`);
            else if (indexHasText) notes.push("⚠️ Contradiction: the PDF itself has no text layer, but Zotero's index has text for it (OCR or another extractor).");
            else notes.push("⚠️ The PDF has no text layer (scanned?) and Zotero's index has no text either — only images can be shown.");
            if (indexHasText && source !== "file") {
              await closePdf(handle).catch(() => {});
              notes.push("ℹ️ Using Zotero's text index instead (no page numbers).");
              throw Object.assign(new Error("fallback to index"), { fallback: true });
            }
          }
        } else if (/html/i.test(d.contentType || "")) {
          doc = buildHtmlDocument(await parseHtml(snapshotHtml(file.bytes, d.filename)));
        } else {
          throw new Error(`no reader for content type '${d.contentType}'`);
        }
        // Messages about the analysis itself belong to the parsed document:
        // a later call served from the cache must report them again.
        const entry = { doc, handle, library: file.library, parseNotes: notes.slice(file.notes.length) };
        rememberParsed(cacheKey, entry);
        return { ...entry, notes };
      } catch (e) {
        if (source === "file") throw e;
        if (!e.fallback) notes.push(`ℹ️ Couldn't analyse the original file (${firstLine(e)}) — using Zotero's text index.`);
      }
    }
  }
  const r = await resolveFullText(key, library_type, library_id);
  if (r.status !== "content") throw new Error(formatFullTextResult(r, key));
  notes.push(indexingStatusLine(r));
  notes.push(...plausibilityNotes(textPlausibility(r.content)));
  notes.push("ℹ️ Reading order is Zotero's index order; it can differ from the page layout (columns, footnotes, tables).");
  return { doc: buildIndexDocument(r.content), handle: null, library: r.library, notes };
}

// ---------------------------------------------------------------------------
// Which file to read for an item key: the attachment itself, the attachment
// of a parent item, or — for a book section without its own file — the book's
// file, narrowed to the chapter.
// ---------------------------------------------------------------------------

const pinnedLibrary = (lib) => ({ library_type: lib.type === "groups" ? "group" : "user", library_id: String(lib.id) });

// ISBNs in a field (it can hold several, with or without hyphens).
function isbnSet(field) {
  return new Set(String(field || "").toUpperCase().replace(/(\d)[-\u2010-\u2013](?=[\dX])/g, "$1").match(/\b(?:97[89]\d{10}|\d{9}[\dX])\b/g) || []);
}
// Two titles equal when case, punctuation and spacing are ignored.
const looseEq = (a, b) => String(a || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() === String(b || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// The best readable attachment of an item: a stored PDF, else a web snapshot
// (children that count as in the trash are not considered). Returns {key,
// title, contentType} or null.
async function readableAttachment(parentKey, library) {
  const { kept: children } = await withoutTrash(library.type, library.id, await singleFetch(library.type, library.id, `/items/${encodeURIComponent(parentKey)}/children?format=json&limit=100`));
  const atts = children.filter((c) => c.data && c.data.itemType === "attachment" && c.data.linkMode !== "linked_url");
  const pick = atts.find((c) => c.data.contentType === "application/pdf") || atts.find((c) => /html/i.test(c.data.contentType || ""));
  return pick ? { key: pick.key, title: pick.data.title || pick.data.filename || "", contentType: pick.data.contentType } : null;
}

// The book a book section belongs to: Zotero's "Related" link first, then a
// book in the same (then any accessible) library with the same ISBN or title.
async function findBookOf(section, library) {
  const d = section.data || {};
  const rel = d.relations && d.relations["dc:relation"];
  for (const uri of rel ? [].concat(rel) : []) {
    const k = String(uri).split("/").pop();
    try {
      const it = await singleFetch(library.type, library.id, `/items/${encodeURIComponent(k)}?format=json`);
      if (it && it.data && it.data.itemType === "book" && !(await trashNote(library.type, library.id, it))) return { book: it, library, via: "Zotero 'Related' link" };
    } catch {
      // related item not readable here
    }
  }
  if (!d.bookTitle && !d.ISBN) return null;
  const wantIsbn = isbnSet(d.ISBN);
  const libs = [library, ...(await getAccessibleLibraries()).filter((l) => !(l.type === library.type && String(l.id) === String(library.id)))];
  for (const lib of libs) {
    const query = d.bookTitle || [...wantIsbn][0];
    const params = new URLSearchParams({ itemType: "book", q: query, qmode: d.bookTitle ? "titleCreatorYear" : "everything", format: "json", limit: "25" });
    let books = [];
    try {
      books = (await withoutTrash(lib.type, lib.id, await singleFetch(lib.type, lib.id, `/items?${params}`))).kept;
    } catch {
      continue;
    }
    const byIsbn = wantIsbn.size ? books.find((b) => [...isbnSet(b.data.ISBN)].some((x) => wantIsbn.has(x))) : null;
    if (byIsbn) return { book: byIsbn, library: lib, via: "same ISBN" };
    const byTitle = d.bookTitle ? books.find((b) => looseEq(b.data.title, d.bookTitle)) : null;
    if (byTitle) return { book: byTitle, library: lib, via: "same book title" };
  }
  return null;
}

// What to read for an item key: the attachment itself, a parent's readable
// attachment, or — for a book section without a file — its book's attachment
// with the chapter to narrow to. Returns {attachmentKey, library, notes,
// chapter?, resolvedFrom?}. An item that counts as in the trash is still read
// (both APIs give it by key), with a note first.
async function resolveReadable(itemKey, library_type, library_id) {
  const key = requireNonBlank(itemKey, "item_key");
  const { data: item, library } = await fetchAcrossLibraries(`/items/${encodeURIComponent(key)}?format=json`, library_type, library_id);
  const target = await resolveReadableItem(key, item, library);
  const inTrash = await trashNote(library.type, library.id, item);
  if (inTrash) target.notes = [inTrash, ...target.notes];
  return target;
}

// resolveReadable's work for an item already fetched.
async function resolveReadableItem(key, item, library) {
  const d = item.data || {};
  if (d.itemType === "attachment") return { attachmentKey: key, library, notes: [] };
  const own = await readableAttachment(key, library);
  if (own) {
    return { attachmentKey: own.key, library, notes: [`ℹ️ '${key}' is a ${d.itemType}; reading its attachment '${own.key}'${own.title ? ` (${own.title})` : ""}.`] };
  }
  if (d.itemType === "bookSection") {
    const found = await findBookOf(item, library);
    if (!found) {
      throw new Error(
        `'${key}' (book section "${d.title || ""}") has no attachment, and no book "${d.bookTitle || "?"}"` +
          `${d.ISBN ? ` (ISBN ${d.ISBN})` : ""} was found in the accessible libraries to read it from.`
      );
    }
    const att = await readableAttachment(found.book.key, found.library);
    if (!att) {
      throw new Error(`'${key}' (book section) has no attachment; its book '${found.book.key}' ("${found.book.data.title}") was found (${found.via}) but has no attachment either.`);
    }
    return {
      attachmentKey: att.key,
      library: found.library,
      chapter: { title: d.title || "", pages: d.pages || "" },
      resolvedFrom: { sectionKey: key, bookKey: found.book.key, bookTitle: found.book.data.title, via: found.via },
      notes: [`ℹ️ '${key}' (book section) has no attachment; reading it from the book "${found.book.data.title}" ('${found.book.key}', found by ${found.via}), attachment '${att.key}'.`],
    };
  }
  throw new Error(`'${key}' is a ${d.itemType} without a stored PDF or web-page attachment.`);
}

// Narrows a book document to the chapter, with notes on how.
function narrowToChapter(doc, chapter, notes) {
  const loc = locateChapter(doc, chapter);
  if (!loc) {
    notes.push(
      `⚠️ The chapter "${chapter.title}"${chapter.pages ? ` (pages ${chapter.pages})` : ""} couldn't be located in the book ` +
        "(no matching page labels, no heading with its title) — the whole book is used."
    );
    return doc;
  }
  notes.push(`ℹ️ Chapter located by ${loc.via}: ${pageRef(doc, loc.range[0])} to ${pageRef(doc, loc.range[1])}.`);
  if (!loc.titleFound) notes.push(`⚠️ The chapter title wasn't found at the start of that page range — check with get_document_element (page "${pageRef(doc, loc.range[0])}").`);
  return restrictDocument(doc, loc);
}

// The head of a document answer: attachment, library, source, reading order,
// pages, tagged, two-column pages.
function documentHead(attachmentKey, library, doc) {
  const out = { attachmentKey, library: libraryRef(library), source: doc.source, readingOrder: doc.readingOrder };
  if (doc.pages) out.pages = doc.pages;
  if (doc.tagged) out.tagged = true;
  if (doc.twoColumnPages && doc.twoColumnPages.length) out.twoColumnPages = doc.twoColumnPages.map((p) => pageRef(doc, p));
  return out;
}

// A PNG as an MCP image content block.
const imageBlock = (png) => ({ type: "image", data: png.toString("base64"), mimeType: "image/png" });

// Resolves the `limit` search parameter, defaulting to 10. Validates
// explicitly rather than `limit || 10`, which would silently coerce a
// deliberately-passed 0 into the default — 0 is falsy in JS, so that bug
// would be invisible to a caller who has a real reason to pass it.
function resolveSearchLimit(limit) {
  if (limit === undefined) return 10;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`'limit' must be a positive integer if provided (got: ${limit}).`);
  }
  return limit;
}

// Resolves the optional `tag` filter: trims it, and treats a whitespace-only
// value as "no filter" (returns undefined) rather than sending a tag that
// can never match anything and silently producing zero results.
function resolveSearchTag(tag) {
  if (typeof tag !== "string") return tag;
  const trimmed = tag.trim();
  return trimmed === "" ? undefined : trimmed;
}

// ---------------------------------------------------------------------------
// "Date added" / "added by" filtering
//
// Zotero's API has no server-side filter for either (only `sort=dateAdded`
// and `sort=addedBy`; `since` is a library *version*, not a date — see
// https://www.zotero.org/support/dev/web_api/v3/basics). So filtering happens
// here, on two fields every JSON item already carries:
//   - data.dateAdded           ISO 8601, present on every item
//   - meta.createdByUser       { id, username, name?, ... } — documented for
//                              group items; personal-library items don't have
//                              it (everything there was added by the owner).
//
// Guards, each of which turns a silent wrong answer into a visible note:
//   1. invalid date strings / after > before       -> thrown, parameter-named error
//   2. item without a parseable dateAdded           -> counted and reported, never silently dropped
//   3. "added by" not reported for an item          -> counted; if NO item in a library had it,
//                                                     the user filter is reported as unverifiable
//                                                     instead of returning a misleading "0 matches"
//   4. response not actually sorted by dateAdded    -> early stop is disabled and the whole
//                                                     library is scanned (the filter itself never
//                                                     depends on order — only the stop does)
// ---------------------------------------------------------------------------

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Parses one date bound. A date-only value (YYYY-MM-DD) is interpreted in
// UTC and made inclusive: as a lower bound it means 00:00:00.000, as an
// upper bound 23:59:59.999 of that day — so added_after=added_before=D means
// "added on day D". Anything else must be a full ISO 8601 date-time.
function parseDateBound(value, paramName, { endOfDay = false } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`'${paramName}' must be a non-empty ISO 8601 date (YYYY-MM-DD) or date-time if provided.`);
  }
  const v = value.trim();
  let ms;
  if (DATE_ONLY_RE.test(v)) {
    ms = Date.parse(`${v}T00:00:00.000Z`);
    // Date.parse accepts e.g. 2026-02-31 by rolling over; reject that instead
    // of silently filtering on a different day than the caller meant.
    if (!Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) !== v) ms = NaN;
    if (!Number.isNaN(ms) && endOfDay) ms += 24 * 60 * 60 * 1000 - 1;
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(v)) {
    ms = Date.parse(v);
  } else {
    ms = NaN;
  }
  if (Number.isNaN(ms)) {
    throw new Error(
      `'${paramName}' is not a valid ISO 8601 date (YYYY-MM-DD) or date-time (e.g. 2026-09-01T12:00:00Z): got '${v}'.`
    );
  }
  return ms;
}

// Validates and normalizes all three filter params together. Returns null
// when no filter is requested at all, so callers can skip the whole path.
function resolveAddedFilter({ added_after, added_before, added_by } = {}) {
  const afterMs = parseDateBound(added_after, "added_after");
  const beforeMs = parseDateBound(added_before, "added_before", { endOfDay: true });
  if (afterMs !== null && beforeMs !== null && afterMs > beforeMs) {
    throw new Error(
      `'added_after' (${added_after}) is later than 'added_before' (${added_before}) — no item could match.`
    );
  }
  let addedBy = null;
  if (added_by !== undefined && added_by !== null) {
    if (typeof added_by !== "string" || added_by.trim() === "") {
      throw new Error("'added_by' must not be empty if provided. Omit it to include items added by anyone.");
    }
    addedBy = added_by.trim();
  }
  if (afterMs === null && beforeMs === null && addedBy === null) return null;
  return { afterMs, beforeMs, addedBy };
}

// dateAdded as epoch ms, or null if missing/unparseable (guard 2).
function itemAddedMs(item) {
  const raw = item && item.data && item.data.dateAdded;
  if (typeof raw !== "string" || raw === "") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

// Who added this item, as far as the response tells us:
//   { source: "createdByUser", id, username, name }  — explicit, from meta
//   { source: "libraryOwner",  id, username, name }  — personal library, owner known
//   { source: "unknown" }                            — nothing to go on (guard 3)
function resolveAddedBy(item, owner = keyOwner) {
  const cbu = item && item.meta && item.meta.createdByUser;
  if (cbu && typeof cbu === "object" && (cbu.username || cbu.name || cbu.id !== undefined)) {
    return {
      source: "createdByUser",
      id: cbu.id !== undefined && cbu.id !== null ? String(cbu.id) : null,
      username: cbu.username || null,
      name: cbu.name || null,
    };
  }
  const lib = item && item._library;
  if (lib && lib.type === "users" && owner && (owner.username || owner.displayName || owner.id)) {
    return { source: "libraryOwner", id: owner.id || null, username: owner.username, name: owner.displayName };
  }
  return { source: "unknown" };
}

// Case-insensitive exact match against any identifier Zotero gave us
// (username, display name, numeric user ID). Exact rather than substring,
// so "anna" doesn't silently also match "johanna".
function addedByMatches(info, needle) {
  if (!info || info.source === "unknown") return false;
  const n = needle.toLowerCase();
  return [info.username, info.name, info.id].some((v) => typeof v === "string" && v.toLowerCase() === n);
}

// Applies the filter to an already-fetched list of items (search_items path).
// Never drops an item silently: every exclusion reason is counted.
function filterItemsByAdded(items, filter, owner = keyOwner) {
  const stats = { missingDate: 0, userReported: 0, userUnknown: 0, dateMatched: 0 };
  if (!filter) return { items, stats };
  const kept = [];
  for (const it of items) {
    const ms = itemAddedMs(it);
    if (filter.afterMs !== null || filter.beforeMs !== null) {
      if (ms === null) { stats.missingDate++; continue; }
      if (filter.afterMs !== null && ms < filter.afterMs) continue;
      if (filter.beforeMs !== null && ms > filter.beforeMs) continue;
    }
    stats.dateMatched++;
    if (filter.addedBy !== null) {
      const info = resolveAddedBy(it, owner);
      if (info.source === "unknown") {
        stats.userUnknown++;
        if (it._library && it._library.type === "users" && !owner) stats.personalOwnerUnknown = true;
        continue;
      }
      stats.userReported++;
      if (!addedByMatches(info, filter.addedBy)) continue;
    }
    kept.push(it);
  }
  return { items: kept, stats };
}

// Human-readable warnings for the counters above. Empty string if nothing
// needs flagging.
function addedFilterWarnings(stats, filter, scopeLabel = "") {
  if (!filter) return "";
  const where = scopeLabel ? ` in ${scopeLabel}` : "";
  const lines = [];
  if (stats.missingDate > 0) {
    lines.push(
      `⚠️ ${stats.missingDate} item(s)${where} had no parseable dateAdded and were excluded from the date filter.`
    );
  }
  if (filter.addedBy !== null && stats.userUnknown > 0) {
    if (stats.userReported === 0) {
      lines.push(
        `⚠️ Zotero reported no "added by" information for any of the ${stats.userUnknown} date-matching item(s)${where} ` +
          `(no meta.createdByUser in the API response${stats.personalOwnerUnknown ? ", and the library owner is unknown in local mode" : ""}). ` +
          `The added_by filter could NOT be applied here — "no results" does not mean nobody matching '${filter.addedBy}' added anything.`
      );
    } else {
      lines.push(
        `⚠️ ${stats.userUnknown} date-matching item(s)${where} had no "added by" information and were excluded, ` +
          `since it can't be verified who added them.`
      );
    }
  }
  if (stats.unsorted) {
    lines.push(
      `ℹ️ Zotero's response${where} was not in dateAdded order as requested, so the whole library was scanned ` +
        `instead of stopping early. Results are still correct; the call was just slower.`
    );
  }
  return lines.join("\n");
}

// Walks one library newest-added first and stops as soon as it's past
// added_after (guard 4 permitting). Returns matches plus the counters.
async function listItemsByAddedInLibrary(lib, filter, { itemType, topLevelOnly = true, limit = 25, owner = keyOwner } = {}) {
  const pageSize = 100;
  const base = topLevelOnly ? "/items/top" : "/items";
  const stats = { missingDate: 0, userReported: 0, userUnknown: 0, dateMatched: 0, unsorted: false, scanned: 0 };
  const kept = [];
  let start = 0;
  let prevMs = null;
  let hitLimit = false;
  while (true) {
    const params = new URLSearchParams({
      sort: "dateAdded",
      direction: "desc",
      format: "json",
      limit: String(pageSize),
      start: String(start),
    });
    if (itemType) params.set("itemType", itemType);
    const page = await singleFetch(lib.type, lib.id, `${base}?${params.toString()}`);
    if (!Array.isArray(page)) {
      throw new Error(`Unexpected response from ${lib.type}/${lib.id}${base}: expected a JSON array of items.`);
    }
    let pastLowerBound = false;
    // the trash rule (with corrected child counts); the order checks below
    // run on the rest
    const notTrashed = new Map((await withoutTrash(lib.type, lib.id, page)).kept.map((it) => [it.key, it]));
    for (const raw of page) {
      if (!notTrashed.has(raw.key)) continue;
      const it = { ...notTrashed.get(raw.key), _library: lib };
      stats.scanned++;
      const ms = itemAddedMs(it);
      if (ms === null) {
        if (filter && (filter.afterMs !== null || filter.beforeMs !== null)) { stats.missingDate++; continue; }
      } else {
        if (prevMs !== null && ms > prevMs) stats.unsorted = true;
        prevMs = ms;
        if (filter && filter.beforeMs !== null && ms > filter.beforeMs) continue;
        if (filter && filter.afterMs !== null && ms < filter.afterMs) { pastLowerBound = true; continue; }
      }
      stats.dateMatched++;
      if (filter && filter.addedBy !== null) {
        const info = resolveAddedBy(it, owner);
        if (info.source === "unknown") {
          stats.userUnknown++;
          if (lib.type === "users" && !owner) stats.personalOwnerUnknown = true;
          continue;
        }
        stats.userReported++;
        if (!addedByMatches(info, filter.addedBy)) continue;
      }
      if (kept.length >= limit) { hitLimit = true; continue; }
      kept.push(it);
    }
    // Stop decisions happen per page, after the whole page was checked for
    // order, so a disorder anywhere in the page disables the early stop.
    if (page.length < pageSize) break;
    if (!stats.unsorted && (pastLowerBound || hitLimit)) break;
    start += pageSize;
  }
  return { library: lib, items: kept, stats, hitLimit };
}

// list_items_by_added over one library or every accessible one: {libraries:
// [per-library result], errors}. A pinned library that fails is the whole
// answer (thrown); otherwise a failing library is listed in errors.
async function listItemsByAdded(filter, { library_type, library_id, ...opts } = {}) {
  const targetLibs = await resolveTargetLibraries(library_type, library_id);
  const libraries = [];
  const errors = [];
  for (const lib of targetLibs) {
    try {
      libraries.push(await listItemsByAddedInLibrary(lib, filter, { ...opts, owner: keyOwner }));
    } catch (e) {
      if (library_id) throw e; // a pinned library failing is the whole answer
      const detail = e.zoteroMessage ? `HTTP ${e.status} — "${e.zoteroMessage}"` : e.message.split("\n")[0];
      errors.push(`${lib.name || `${lib.type}/${lib.id}`} (${lib.type}/${lib.id}): ${detail}`);
    }
  }
  return { libraries, errors };
}

// True if any single library returned a full page of `limit` results, i.e.
// Zotero may have had more matches that were never seen by the filter.
function anyLibraryHitLimit(items, limit) {
  const perLib = new Map();
  for (const it of items) {
    const k = it._library ? `${it._library.type}/${it._library.id}` : "?";
    perLib.set(k, (perLib.get(k) || 0) + 1);
  }
  return [...perLib.values()].some((n) => n >= limit);
}

// The added-filter in words, for notes.
function describeAddedFilter(filter) {
  if (!filter) return "no filter";
  const parts = [];
  if (filter.afterMs !== null) parts.push(`added on/after ${new Date(filter.afterMs).toISOString()}`);
  if (filter.beforeMs !== null) parts.push(`added on/before ${new Date(filter.beforeMs).toISOString()}`);
  if (filter.addedBy !== null) parts.push(`added by '${filter.addedBy}'`);
  return parts.join(", ");
}

// library_id/library_type deliberately stay untightened here (no .min(1),
// no cross-field .refine()): inputSchema is a flat map of independent Zod
// fields, not a single z.object(...) that could express "library_type
// requires library_id" as one rule spanning both. That cross-field pairing
// check — plus rejecting library_id === "" specifically, since Zod would
// otherwise accept it as a valid (if empty) string — stays in
// validateLibraryParams() in the handler/fetch layer below.
const libraryParams = {
  library_type: z
    .enum(["user", "group"])
    .optional()
    .describe(
      "Rarely needed: pins the search/lookup to just this library type instead of " +
        "checking all accessible libraries. Requires library_id to also be set — " +
        "providing this without library_id is rejected with an error."
    ),
  library_id: z
    .string()
    .optional()
    .describe(
      "Pin the search/lookup to one library instead of checking all accessible libraries: its ID " +
        "or its name as list_libraries gives it (e.g. 'DarTwin', 'My Library'; case-insensitive). Omit entirely to " +
        "search everything and see which library each result came from — do not pass " +
        "an empty string for that; it's rejected with an error instead of silently " +
        "falling back to 'search everything'."
    ),
};

// collection / include_subcollections, shared by the tools that list items.
const collectionParams = {
  collection: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Only items of this collection: its key (e.g. 'AB12CD34'), its name (e.g. 'Resources JKU') or its path " +
        "from the top ('Parent/Child'), case-insensitive. Looked for in the libraries in scope (library_id narrows " +
        "it). A name that fits several collections is refused with the candidates; list_collections lists them all."
    ),
  include_subcollections: z
    .boolean()
    .optional()
    .describe("With collection: also the items of all its subcollections, at every depth, each item once. Default: true."),
};

const addedFilterParams = {
  added_after: z
    .string()
    .trim()
    .optional()
    .describe(
      "Only items added on/after this point. ISO 8601: YYYY-MM-DD (start of that day, UTC) or a full " +
        "date-time like 2026-09-01T08:00:00Z. Invalid dates are rejected with an error."
    ),
  added_before: z
    .string()
    .trim()
    .optional()
    .describe(
      "Only items added on/before this point. YYYY-MM-DD means end of that day (UTC, inclusive), so " +
        "added_after=added_before=D means 'added on day D'. Or a full ISO 8601 date-time."
    ),
  added_by: z
    .string()
    .trim()
    .optional()
    .describe(
      "Only items added by this Zotero user — exact, case-insensitive match on username, display name, or " +
        "numeric user ID. Group items carry this ('Added By' in Zotero). My Library items count as added by " +
        "the API key's owner. If Zotero doesn't report who added the items, the result says so explicitly " +
        "instead of returning a misleading empty list."
    ),
};

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Creator handling
//
// Two different failure modes, handled two different ways:
//   - a caller in THIS file passes a bad argument (wrong type, typo'd role
//     name) — that's a bug in our own code, so it throws immediately with a
//     specific message. It should never reach a user.
//   - Zotero's data itself is malformed or incomplete (a creator with no
//     name fields, a missing creatorType) — that's not a bug we can fix by
//     crashing, so it's absorbed into an explicit, visible placeholder and
//     the response still comes back. One bad record must not take out an
//     entire metadata lookup.
// ---------------------------------------------------------------------------

const CREATOR_ROLE_ORDER = [
  "author", "editor", "seriesEditor", "translator", "contributor",
  "bookAuthor", "reviewedAuthor",
];

// Throws when 'creators' is neither an array nor null/undefined.
function assertCreatorsArg(creators, fnName) {
  if (creators != null && !Array.isArray(creators)) {
    throw new TypeError(
      `${fnName}: 'creators' must be an array, null, or undefined — got ${typeof creators}`
    );
  }
}

/**
 * @returns {string} Always non-empty. A creator with no name field at all
 *   returns the literal "(unnamed creator)" — never "", which would vanish
 *   silently inside a "; "-joined list and understate the creator count.
 */
function creatorDisplayName(c) {
  if (!c || typeof c !== "object") return "(unnamed creator)";
  if (c.name) return c.name;
  const parts = [c.lastName, c.firstName].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "(unnamed creator)";
}

/**
 * Group raw Zotero creators by their creatorType.
 * @param {Array<object>|null|undefined} creators
 * @returns {Map<string,string[]>} Never null. A creator with a missing or
 *   non-string creatorType is filed under "unknown" — never silently
 *   folded into "author", which is exactly how the original bug
 *   misattributed editors.
 * @throws {TypeError} if creators is provided but isn't an array.
 */
function extractCreatorsByType(creators) {
  assertCreatorsArg(creators, "extractCreatorsByType");
  const byType = new Map();
  let counted = 0;
  for (const c of creators || []) {
    const type =
      typeof c?.creatorType === "string" && c.creatorType.trim() !== ""
        ? c.creatorType
        : "unknown";
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(creatorDisplayName(c));
    counted++;
  }
  // Internal self-check, not a data check: every input creator must land in
  // exactly one bucket. If this ever fires, the grouping loop above was
  // edited incorrectly — throw loudly rather than silently returning a
  // count that doesn't match the input.
  const total = [...byType.values()].reduce((n, arr) => n + arr.length, 0);
  assert.strictEqual(
    total, counted,
    `extractCreatorsByType: internal error — grouped ${total} names from ${counted} input creators`
  );
  return byType;
}

/**
 * Targeted lookup: one role's names, nothing else computed.
 * @returns {string[]} Always an array; empty (never undefined) if the role
 *   isn't present.
 * @throws {TypeError} if `type` is missing or empty — always a caller bug
 *   (a hardcoded typo), never something Zotero's data could cause.
 */
function creatorsOfType(creators, type) {
  if (typeof type !== "string" || type.trim() === "") {
    throw new TypeError(`creatorsOfType: 'type' must be a non-empty string, got ${JSON.stringify(type)}`);
  }
  return extractCreatorsByType(creators).get(type) || [];
}

/**
 * Full structured retrieval — every known role as its own field, plus any
 * role present in the data but not in CREATOR_ROLE_ORDER, appended at the
 * end so nothing is ever silently dropped.
 * @returns {Object<string,string>} Every key present with a value: the
 *   "; "-joined names, or the empty string "" if that role has none. Never
 *   an absent key. Safe to map straight into fixed CSV columns — no
 *   delimiter to re-split, no conditional presence to check for.
 */
function creatorFields(creators) {
  const byType = extractCreatorsByType(creators);
  const extraRoles = [...byType.keys()].filter((t) => !CREATOR_ROLE_ORDER.includes(t));
  const fields = {};
  for (const role of [...CREATOR_ROLE_ORDER, ...extraRoles]) {
    fields[role] = (byType.get(role) || []).join("; ");
  }
  return fields;
}

// ---------------------------------------------------------------------------
// JSON output
//
// Every record-returning tool answers with one compact JSON object (no
// indentation). Field names are Zotero's technical names exactly as in its
// API (e.g. "publicationTitle", "DOI") — no translated labels; use
// list_item_fields with a locale to look those up when needed.
//
// Three levels for items (search_items, list_items_by_added, item_metadata):
//   detail "summary"  quick overview: key, library, itemType, title,
//                     filename, creators, date, where published (e.g.
//                     publicationTitle, bookTitle), DOI, abstractExcerpt,
//                     tags, dateAdded, meta.createdByUser, meta.numChildren.
//   detail "all"      no names listed anywhere: loops over everything Zotero
//                     returns for the item — every non-empty data field (in
//                     Zotero's order) as "data" and every non-empty meta
//                     property as "meta".
//   fields [...]      any names, matched per item against what that item
//                     actually has: createdByUser first (filled in for My
//                     Library), then data fields, then meta properties. The
//                     value, null if the item has the property but it's
//                     empty, and the name under "notInType" if the item has
//                     no such property (Zotero only returns data fields valid
//                     for the type, empty ones as ""). A name found in none of
//                     the returned items is reported in "notes", with a hint
//                     for wrong capitalisation.
// Hints and warnings go into a "notes" array; per-library failures into
// "errors".
// ---------------------------------------------------------------------------

// Decision: item answers use Zotero's own field names, values and places
//   (data fields as Zotero names them, meta properties under 'meta');
//   where the MCP gives less than Zotero, the name says so
//   (abstractExcerpt); where it adds to Zotero's value, the name stays
//   (meta.createdByUser of My Library, filled from the key owner).
// Why: one vocabulary for every tool, the same as list_item_fields and
//   Zotero's documentation; the earlier own names (source, addedBy,
//   creators by role, tags as names with automaticTags apart, fields) said
//   different things under one name — 'tags' held the automatic tags in the
//   summary but not with detail 'all'. Grouping creators by role came from
//   an MCP bug (editors listed as authors), not from Zotero: Zotero's list
//   already carries each creator's role, and grouping dropped first/last
//   name, person vs institution and the order.
// Alternatives: (a) keep the own names and document them — two vocabularies;
//   (b) Zotero names with the MCP's reshaped values — the same name would
//   mean two things.
// Left out of 'data': key and itemType (in the head), version (a local API
//   version is not a Web API version, so it would differ between the modes).
const DATA_KEYS_NOT_SHOWN = new Set(["key", "version", "itemType"]);

// Where an item was published: the first non-empty of Zotero's
// publicationTitle and the fields based on it (Zotero's schema maps
// bookTitle, proceedingsTitle, … to the base field publicationTitle),
// shown under the item type's own field name.
const PUBLICATION_FIELDS = [
  "publicationTitle", "bookTitle", "proceedingsTitle", "websiteTitle", "blogTitle",
  "forumTitle", "encyclopediaTitle", "dictionaryTitle", "programTitle", "sessionTitle",
];
// The summary's abstract: at most this many characters, as abstractExcerpt.
const ABSTRACT_EXCERPT_CHARS = 300;

// A tool answer with obj as JSON text.
function jsonResult(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

// True for a value worth showing: not undefined/null/"", not an empty array or object.
function isFilled(v) {
  if (v === undefined || v === null || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

// {type: "group"|"user", id, name?} — the ID form is what zotero:// links use.
function libraryRef(lib) {
  if (!lib) return null;
  const ref = { type: lib.type === "groups" || lib.type === "group" ? "group" : "user", id: String(lib.id) };
  if (lib.name) ref.name = lib.name;
  return ref;
}

// zotero:// link that opens a PDF attachment at a page (position counted
// from 0; Zotero's page= counts from 1) — and at an annotation, if given.
function pdfLink(library, attachmentKey, position, annotationKey = null) {
  const lib = library && (library.type === "groups" || library.type === "group") ? `groups/${library.id}` : "library";
  let url = `zotero://open-pdf/${lib}/items/${attachmentKey}?page=${position + 1}`;
  if (annotationKey) url += `&annotation=${annotationKey}`;
  return url;
}

// Output of item_fulltext/get_document_element with every internal
// 'position' (0-based page index) replaced by 'page' ("p. 12" / "pos. 3")
// and 'link'. Returns {value, usedPos} — usedPos: some page had no printed
// number.
function withPages(value, doc, attachmentKey, library) {
  let usedPos = false;
  const linkable = doc.source !== "file-html";
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "endPosition" && typeof v.position === "number") continue;
      if (k === "position" && typeof x === "number") {
        const page = pageRangeRef(doc, x, v.endPosition);
        if (page.startsWith("pos.")) usedPos = true;
        out.page = page;
        if (linkable) out.link = pdfLink(library, attachmentKey, x);
      } else {
        out[k] = walk(x);
      }
    }
    return out;
  };
  return { value: walk(value), usedPos };
}

const POS_NOTE =
  "ℹ️ Pages without a printed page number (e.g. a cover, or a file without numbers) are given as 'pos. N' — " +
  "the N-th page of the file, the same number as page= in the link.";

// A Zotero user object as {id, username, name?}, or null.
function userRef(u) {
  if (!u || typeof u !== "object") return null;
  const ref = {};
  if (u.id !== undefined && u.id !== null) ref.id = String(u.id);
  if (u.username) ref.username = u.username;
  if (u.name) ref.name = u.name;
  return Object.keys(ref).length ? ref : null;
}

// Who added the item, as Zotero's meta.createdByUser ({id, username,
// name}); for My Library, where Zotero has none, the key owner with
// libraryOwner: true; null if Zotero doesn't say.
function createdByUserRef(item) {
  const info = resolveAddedBy(item);
  if (info.source === "unknown") return null;
  const ref = userRef(info);
  if (ref && info.source === "libraryOwner") ref.libraryOwner = true;
  return ref;
}

// Values the MCP fills in where Zotero's own may be missing (see
// createdByUserRef); looked up before Zotero's data and meta.
const COMPUTED_FIELDS = {
  createdByUser: (item) => createdByUserRef(item),
};

// Looks one name up in one item: computed name, then data field, then meta
// property. { found: true, value } or { found: false }.
function lookupProperty(item, name) {
  const d = item.data || {};
  const meta = item.meta || {};
  if (Object.prototype.hasOwnProperty.call(COMPUTED_FIELDS, name)) return { found: true, value: COMPUTED_FIELDS[name](item) };
  if (Object.prototype.hasOwnProperty.call(d, name)) return { found: true, value: d[name] };
  if (Object.prototype.hasOwnProperty.call(meta, name)) return { found: true, value: meta[name] };
  return { found: false };
}

// Every name lookupProperty can resolve for this item.
function propertyNames(item) {
  return [...Object.keys(COMPUTED_FIELDS), ...Object.keys(item.data || {}), ...Object.keys(item.meta || {})];
}

// The fields every item answer starts with: key, library, itemType, title,
// filename (Zotero's fields, each only when present).
function itemHead(item) {
  const d = item.data || {};
  const head = { key: item.key, library: libraryRef(item._library), itemType: d.itemType };
  if (d.title) head.title = d.title;
  if (d.filename) head.filename = d.filename;
  return head;
}

// Zotero's meta with createdByUser filled in where Zotero has none (see
// createdByUserRef); only non-empty values.
function metaJson(item) {
  const meta = {};
  for (const [k, v] of Object.entries(item.meta || {})) {
    if (k !== "createdByUser" && (isFilled(v) || typeof v === "number")) meta[k] = v;
  }
  const by = createdByUserRef(item);
  if (by) meta.createdByUser = by;
  return meta;
}

// An item for detail 'summary': head, creators, date, where published, DOI,
// abstract excerpt, tags, dateAdded, and meta.createdByUser / meta.numChildren.
function itemSummaryJson(item) {
  const d = item.data || {};
  const out = itemHead(item);
  if (isFilled(d.creators)) out.creators = d.creators;
  if (d.date) out.date = d.date;
  const pub = PUBLICATION_FIELDS.find((f) => isFilled(d[f]));
  if (pub) out[pub] = d[pub];
  if (d.DOI) out.DOI = d.DOI;
  if (d.abstractNote) {
    out.abstractExcerpt = d.abstractNote.slice(0, ABSTRACT_EXCERPT_CHARS);
    if (d.abstractNote.length > ABSTRACT_EXCERPT_CHARS) out.abstractTruncated = true;
  }
  if (isFilled(d.tags)) out.tags = d.tags;
  if (d.dateAdded) out.dateAdded = d.dateAdded;
  const full = metaJson(item);
  const meta = {};
  if (full.createdByUser) meta.createdByUser = full.createdByUser;
  if (typeof full.numChildren === "number") meta.numChildren = full.numChildren;
  if (isFilled(meta)) out.meta = meta;
  return out;
}

// No property names needed: everything non-empty that Zotero returns, as
// Zotero's data and meta.
function itemAllJson(item) {
  const d = item.data || {};
  const out = itemHead(item);
  delete out.title; // in data, in Zotero's order
  delete out.filename;
  const data = {};
  for (const [k, v] of Object.entries(d)) {
    if (!DATA_KEYS_NOT_SHOWN.has(k) && isFilled(v)) data[k] = v;
  }
  out.data = data;
  const meta = metaJson(item);
  if (isFilled(meta)) out.meta = meta;
  return out;
}

// An item with only the requested fields: values found (computed, data, meta),
// null for empty ones, and notInType for fields the item type doesn't have.
function itemFieldsJson(item, fields) {
  const out = itemHead(item);
  const values = {};
  const notInType = [];
  for (const f of fields) {
    const r = lookupProperty(item, f);
    if (!r.found) notInType.push(f);
    else values[f] = isFilled(r.value) || typeof r.value === "number" || typeof r.value === "boolean" ? r.value : null;
  }
  out.fields = values;
  if (notInType.length) out.notInType = notInType;
  return out;
}

// One item in the requested shape.
function itemJson(item, { detail = "summary", fields = null } = {}) {
  if (fields) return itemFieldsJson(item, fields);
  return detail === "all" ? itemAllJson(item) : itemSummaryJson(item);
}

// Trims and de-duplicates a `fields` request. Names aren't checked against
// any list: each is matched against what the items actually have.
function normalizeFieldList(fields) {
  if (fields === undefined || fields === null) return null;
  if (!Array.isArray(fields) || fields.length === 0) throw new Error("'fields' must be a non-empty list of property names if provided.");
  const list = [...new Set(fields.map((f) => String(f).trim()).filter(Boolean))];
  if (list.length === 0) throw new Error("'fields' must contain at least one non-empty property name.");
  return list;
}

// Notes for requested names that none of the returned items has — with a
// hint when only the capitalisation differs (e.g. "doi" -> "DOI").
function missingFieldNotes(fields, items) {
  if (!fields || items.length === 0) return [];
  const available = new Set(items.flatMap(propertyNames));
  const notes = [];
  for (const f of fields) {
    if (available.has(f)) continue;
    const match = [...available].find((v) => v.toLowerCase() === f.toLowerCase());
    notes.push(
      match
        ? `⚠️ '${f}' exists in none of the returned items — did you mean '${match}'?`
        : `⚠️ '${f}' exists in none of the returned items (list_item_fields shows Zotero's field names).`
    );
  }
  return notes;
}

// Zotero's schema endpoints (field and type names) — not tied to a library.
async function schemaFetch(pathAndQuery) {
  const src = sources.forKind("schema");
  const url = `${src.base}${pathAndQuery}`;
  const res = await zoteroFetch(url, { headers: sources.headers(src, { Accept: "application/json" }) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw buildApiError(url, res.status, res.statusText, body);
  }
  return res.json();
}

// One annotation as a record. "page" is how the page is cited: "p. 345" /
// "p. iv" from Zotero's page label, or "pos. N" (N-th page of the file) when
// the label is no page number. "link" opens the annotation in Zotero (needs
// the attachment and its library). Absent values are left out.
function annotationJson(item, ctx = null) {
  const d = item.data || {};
  const out = { key: item.key };
  const put = (k, v) => {
    if (isFilled(v) || typeof v === "number") out[k] = v;
  };
  put("annotationType", d.annotationType);
  const position = annotationPositionIndex(d);
  const label = d.annotationPageLabel;
  const kind = pageNumberKind(label, { fromPdf: true });
  if (kind && pageNumberValueOf(label, kind) >= 1) put("page", `p.\u00a0${label}`);
  else if (position !== null) put("page", `pos.\u00a0${position + 1}`);
  if (ctx && position !== null) put("link", pdfLink(ctx.library, ctx.attachmentKey, position, item.key));
  put("annotationColor", d.annotationColor);
  put("annotationText", d.annotationText);
  put("annotationComment", d.annotationComment);
  put("tags", d.tags);
  put("dateAdded", d.dateAdded);
  put("createdByUser", userRef(item.meta && item.meta.createdByUser));
  return out;
}

// A child item for get_children: key, type and what identifies it (title,
// file, content type, link mode, annotation type, note preview).
function childJson(item) {
  const d = item.data || {};
  const out = { key: item.key, itemType: d.itemType };
  const put = (k, v) => {
    if (isFilled(v)) out[k] = v;
  };
  put("title", d.title);
  put("contentType", d.contentType);
  put("filename", d.filename);
  put("linkMode", d.linkMode);
  put("annotationType", d.annotationType);
  if (d.note) out.notePreview = d.note.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return out;
}

// Plain-text hint lines (with their leading emoji) -> notes entries.
function toNotes(text) {
  return String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

// The added-filter as JSON (ISO dates, the user), or null.
function filterJson(filter) {
  if (!filter) return null;
  const out = {};
  if (filter.afterMs !== null) out.addedAfter = new Date(filter.afterMs).toISOString();
  if (filter.beforeMs !== null) out.addedBefore = new Date(filter.beforeMs).toISOString();
  if (filter.addedBy !== null) out.addedBy = filter.addedBy;
  return out;
}

// list_items_by_added's answer: the filter, and per library its items and
// the warnings that could make it incomplete.
function listByAddedJson({ libraries, errors }, filter, { detail = "summary", fields = null, limit } = {}) {
  const out = {
    filter: filterJson(filter) || {},
    order: "newest added first",
    libraries: libraries.map(({ library, items, stats, hitLimit }) => {
      const lib = { library: libraryRef(library), count: items.length, limitReached: Boolean(hitLimit), items: items.map((it) => itemJson(it, { detail, fields })) };
      const notes = toNotes(addedFilterWarnings(stats, filter));
      if (hitLimit) notes.push(`⚠️ Limit of ${limit} reached — more matches exist; raise 'limit'.`);
      if (notes.length) lib.notes = notes;
      return lib;
    }),
  };
  if (errors && errors.length) out.errors = errors;
  return out;
}

// Shared input parameters for the three item tools.
const outputParams = {
  detail: z
    .enum(["summary", "all"])
    .optional()
    .describe(
      "Zotero's field names throughout. 'summary': quick overview per item (key, library, itemType, title, " +
        "filename, creators, date, where published — publicationTitle or e.g. bookTitle —, DOI, abstractExcerpt " +
        "(first 300 characters; abstractTruncated when cut), tags, dateAdded, meta.createdByUser, meta.numChildren). " +
        "'all': everything non-empty Zotero returns for the item, as 'data' (all data fields) and 'meta' (all meta " +
        "properties). meta.createdByUser of a My Library item is the key owner (libraryOwner: true), since Zotero " +
        "records none there. Ignored when 'fields' is given."
    ),
  fields: z
    .array(z.string().trim().min(1))
    .min(1)
    .optional()
    .describe(
      "Only these properties, any names (e.g. ['volume','pages','DOI','numChildren']). Matched per item " +
        "against what that item actually has: createdByUser (filled in for My Library), then Zotero's " +
        "data fields, then its meta properties (e.g. numChildren, parsedDate, creatorSummary). Per item: the " +
        "value, null if present but empty, 'notInType' if the item has no such property. Names found in none " +
        "of the items are reported in 'notes'. list_item_fields shows Zotero's field names."
    ),
};

// ---------------------------------------------------------------------------
// Output schemas
// ---------------------------------------------------------------------------
// MAINTENANCE — read before changing what a tool returns. Every tool that
// answers in JSON declares the shape of that answer here. The schemas are
// documentation for other clients and AIs, not part of the MCP answer: the
// tools return their JSON as text only (no MCP outputSchema/structuredContent
// — some clients would get the answer twice, others would drop the text or
// the images). `node index.js --list-tools` prints them as each tool's
// outputSchema. They are not checked at runtime, only in the tests: every
// test that calls a tool through an MCP client checks the JSON answer
// against its schema (checkOutput; index_test.js, files_test.js,
// collections_test.js, assess_test.js). So: change a tool's output → update
// its schema here in the same change, and run `npm test`. See also CLAUDE.md
// and README "Maintenance".
// Loose on purpose: extra properties are allowed (.passthrough()), and
// properties that aren't always there are optional. item_fulltext and
// audit_index_coverage have no output schema: some of their answers are
// plain text.
const looseObject = (shape) => z.object(shape).passthrough();
const notesOut = z.array(z.string()).optional().describe("Hints and warnings for the reader, each starting with an emoji.");
const errorsOut = z.array(z.string()).optional().describe("Libraries that could not be read; the others answered.");
const libraryOut = looseObject({
  type: z.enum(["user", "group"]),
  id: z.string().describe("Zotero's library ID, as in zotero:// links."),
  name: z.string().optional(),
});
const collectionOut = looseObject({
  library: libraryOut,
  key: z.string(),
  name: z.string(),
  path: z.string().describe("Path from the top, 'Parent/Child'."),
  includeSubcollections: z.boolean(),
  collectionsIncluded: z.number().int(),
});
const filterOut = looseObject({
  addedAfter: z.string().optional().describe("ISO date."),
  addedBefore: z.string().optional().describe("ISO date."),
  addedBy: z.unknown().optional(),
});
const itemOut = looseObject({
  key: z.string(),
  library: libraryOut.nullable().optional(),
  itemType: z.string().optional(),
  title: z.string().optional(),
  filename: z.string().optional(),
  creators: z.array(z.unknown()).optional().describe("Zotero's creators, each with creatorType."),
  date: z.string().optional(),
  DOI: z.string().optional(),
  abstractExcerpt: z.string().optional().describe("detail 'summary': the first 300 characters of abstractNote."),
  abstractTruncated: z.boolean().optional(),
  tags: z.array(z.unknown()).optional(),
  dateAdded: z.string().optional(),
  data: z.record(z.unknown()).optional().describe("detail 'all': every non-empty Zotero field, under Zotero's names."),
  meta: z.record(z.unknown()).optional().describe("Zotero's meta properties, e.g. numChildren, createdByUser."),
  fields: z.record(z.unknown()).optional().describe("With 'fields': the requested properties (null when empty)."),
  notInType: z.array(z.string()).optional().describe("With 'fields': requested names this item doesn't have."),
  collectionPaths: z.array(looseObject({ key: z.string(), name: z.string().nullable(), path: z.string().nullable() })).optional(),
}).describe("One Zotero item: detail 'summary', 'all' or the requested 'fields'.");
const jobOut = {
  jobId: z.string().optional(),
  state: z.string().optional(),
  dryRun: z.boolean().optional(),
  units: z.number().int().optional().describe("Number of PDFs (units) in the job."),
  counts: z.record(z.number()).optional().describe("Units per state."),
  classes: z.record(z.number()).optional().describe("Units per text class combination."),
  time: z.record(z.unknown()).optional(),
  needsDecision: looseObject({ byOldBuild: z.record(z.number()), ask: z.string() }).optional(),
  items: z.array(z.record(z.unknown())).optional().describe("With detail: every unit."),
  note: z.string().optional(),
  notes: z.array(z.string()).optional(),
  error: z.unknown().optional(),
};

const outputSchemas = {
  list_libraries: {
    mode: z.string().describe("Which API answered: web or local."),
    libraries: z.array(libraryOut),
  },
  list_collections: {
    query: z.string().optional(),
    libraries: z.array(
      looseObject({
        library: libraryOut,
        count: z.number().int(),
        collections: z.array(
          looseObject({
            key: z.string(),
            name: z.string(),
            parentCollection: z.string().nullable(),
            path: z.string(),
            numItems: z.number().int().nullable(),
            numCollections: z.number().int().nullable(),
          })
        ),
      })
    ),
    errors: errorsOut,
  },
  search_items: {
    query: z.string().nullable(),
    qmode: z.string().optional(),
    collection: collectionOut.optional(),
    filter: filterOut.optional(),
    count: z.number().int(),
    total: z.number().int().optional().describe("With collection: all matches; 'count' is limited by 'limit'."),
    items: z.array(itemOut),
    coverageReport: z.string().optional().describe("With check_library_coverage: the completeness report as text."),
    notes: notesOut,
    errors: errorsOut,
  },
  item_metadata: {
    item: itemOut,
    notes: notesOut,
  },
  get_document_element: {
    attachmentKey: z.string(),
    library: libraryOut,
    source: z.string().describe("file-pdf, file-html or zotero-index."),
    readingOrder: z.string().optional(),
    pages: z.number().int().optional(),
    element: z.record(z.unknown()).optional().describe("With element_id: the element, with page and link."),
    evidence: z
      .union([z.record(z.unknown()), z.array(z.record(z.unknown()))])
      .optional()
      .describe("What the image blocks after this JSON show: one area, or a list of pages."),
    notes: notesOut,
  },
  get_annotations: {
    library: libraryOut,
    attachmentKey: z.string(),
    status: looseObject({
      complete: z.boolean(),
      stopReason: z.unknown(),
      fetched: z.number().int(),
      start: z.number().int(),
      total: z.number().int().optional(),
      nextStart: z.number().int().optional().describe("Pass as 'start' to fetch the next part."),
      countIssue: z.unknown().optional(),
    }),
    notes: z.array(z.string()),
    annotations: z.array(
      looseObject({
        key: z.string(),
        annotationType: z.string().optional(),
        page: z.string().optional().describe("'p. 345' (printed page) or 'pos. N' (N-th page of the file)."),
        link: z.string().optional().describe("zotero://open-pdf link to the annotation."),
        annotationColor: z.string().optional(),
        annotationText: z.string().optional(),
        annotationComment: z.string().optional(),
        tags: z.array(z.unknown()).optional(),
        dateAdded: z.string().optional(),
        createdByUser: z.unknown().optional(),
      })
    ),
  },
  get_children: {
    library: libraryOut,
    parentKey: z.string(),
    count: z.number().int(),
    children: z.array(
      looseObject({
        key: z.string(),
        itemType: z.string().optional(),
        title: z.string().optional(),
        contentType: z.string().optional(),
        filename: z.string().optional(),
        linkMode: z.string().optional(),
        annotationType: z.string().optional(),
        notePreview: z.string().optional(),
      })
    ),
    notes: notesOut,
  },
  list_items_by_added: {
    collection: collectionOut.optional(),
    filter: filterOut,
    order: z.string(),
    libraries: z.array(
      looseObject({
        library: libraryOut,
        count: z.number().int(),
        limitReached: z.boolean(),
        items: z.array(itemOut),
        notes: notesOut,
      })
    ),
    notes: notesOut,
    errors: errorsOut,
  },
  list_item_fields: {
    itemType: z.string().optional(),
    locale: z.string().optional(),
    itemTypes: z.array(z.union([z.string(), z.record(z.unknown())])).optional(),
    fields: z.array(z.union([z.string(), z.record(z.unknown())])).describe("Field names; with locale {field, localized}."),
    creatorTypes: z.array(z.union([z.string(), z.record(z.unknown())])).optional(),
    alsoAccepted: z.record(z.unknown()),
  },
  assess_attachments: jobOut,
  assessment_job: {
    ...jobOut,
    jobs: z.array(z.record(z.unknown())).optional().describe("action 'list': the jobs."),
  },
};

// ---------------------------------------------------------------------------
// Server + tools
// ---------------------------------------------------------------------------

const server = new McpServer({ name: "zotero-annotations", version: "2.0.0" });

// Every tool's input schema, keyed by tool name — the exact object handed to
// the MCP SDK. Exported so tests can check the validation rules on our own
// data, without reaching into the SDK's private `_registeredTools` field
// (which is undocumented and can change with any SDK update).
const toolSchemas = {};

// Registers an MCP tool and remembers its input schema (for tests). The
// handler runs in a source context (source.js): every read it makes, and
// every job it starts, asks that context which API to use. For now the
// configured mode; the hybrid mode will choose here, once per call.
function defineTool(name, config, handler) {
  toolSchemas[name] = config.inputSchema;
  return server.registerTool(name, config, (...args) => sources.run(sources.configured, () => handler(...args)));
}

// Checks a tool's JSON answer against its output schema (outputSchemas):
// { ok: true } or { ok: false, error }. Used by the tests only — the schemas
// are not enforced at runtime. A tool without a schema is an error, so a
// test can't silently skip one.
function checkOutput(name, value) {
  const shape = outputSchemas[name];
  if (!shape) return { ok: false, error: `no output schema for '${name}'` };
  const r = z.object(shape).safeParse(value);
  return r.success ? { ok: true } : { ok: false, error: r.error.message };
}

defineTool(
  "list_libraries",
  {
    title: "List accessible Zotero libraries",
    description:
      "Discover which libraries this API key can access: the personal 'My Library' " +
      "and every group (e.g. DarTwin) the key has permission to read. Useful for " +
      "reference — the other tools don't need a library_id: they " +
      "check every accessible library automatically by default; where given, library_id " +
      "takes the ID or the name listed here. Returns JSON: " +
      "{mode, libraries: [{type, id, name}]}.",
    inputSchema: {},
  },
  async () => {
    const libs = await getAccessibleLibraries();
    const out = { mode: sources.current().kind, libraries: libs.map(libraryRef) };
    return jsonResult(out);
  }
);

defineTool(
  "list_collections",
  {
    title: "List Zotero collections",
    description:
      "List the collections (folders) of every accessible library, or of one (library_id: ID or name). Per " +
      "collection: key, name, parentCollection, path from the top ('Parent/Child'), and Zotero's counts of its direct " +
      "items and direct subcollections. 'query' keeps the collections whose path contains it (case-insensitive). The " +
      "key, name or path can be passed as 'collection' to search_items, list_items_by_added, audit_index_coverage and " +
      "assess_attachments. Returns JSON: {libraries: [{library, count, collections}], errors?}.",
    inputSchema: {
      query: z.string().trim().min(1).optional().describe("Only collections whose path contains this text (case-insensitive)."),
      ...libraryParams,
    },
  },
  async ({ query, library_type, library_id }) => {
    const libs = await resolveTargetLibraries(library_type, library_id);
    const needle = query ? query.toLocaleLowerCase() : null;
    const libraries = [];
    const errors = [];
    for (const lib of libs) {
      try {
        const cols = (await fetchCollections(lib)).filter((c) => !needle || c.path.toLocaleLowerCase().includes(needle));
        libraries.push({ library: libraryRef(lib), count: cols.length, collections: cols });
      } catch (e) {
        if (library_id) throw e;
        errors.push(`${lib.name || `${lib.type}/${lib.id}`} (${lib.type}/${lib.id}): ${e.zoteroMessage ? `HTTP ${e.status} — "${e.zoteroMessage}"` : e.message.split("\n")[0]}`);
      }
    }
    const out = { ...(query ? { query } : {}), libraries };
    if (errors.length) out.errors = errors;
    return jsonResult(out);
  }
);

// Small, separately-testable piece: the reminder shown when a full-text
// search ran without check_library_coverage — named so it's easy to find
// and verify in isolation, same reasoning as resolveSearchLimit/resolveSearchTag.
function coverageNotCheckedReminder(qmode) {
  if (qmode !== "everything") return "";
  return (
    "\n\nℹ️ Library-wide completeness was not checked before this search (check_library_coverage " +
    "was not set to true) — a relevant document could be missing from these results entirely, either " +
    "because it has no attachment at all, or because its matching text falls outside what Zotero indexed."
  );
}

// search_items with collection: the collection's items (subtree by default),
// optionally narrowed by query / tag / the added filter; limit counts all
// results together (default 100) and 'total' says how many matched.
async function searchInCollection({
  query, qmode, tag, limit, detail, fields, added_after, added_before, added_by,
  check_library_coverage, check_no_attachment, check_no_index, check_partial, check_implausible, stop_at_first_partial,
  collection, include_subcollections, library_type, library_id,
}) {
  const q = isBlank(query) ? null : query.trim();
  const resolvedLimit = limit === undefined ? 100 : resolveSearchLimit(limit);
  const resolvedTag = resolveSearchTag(tag);
  const resolvedQmode = qmode || "titleCreatorYear";
  const addedFilter = resolveAddedFilter({ added_after, added_before, added_by });
  const fieldList = normalizeFieldList(fields);
  const scope = await resolveCollection(collection, { includeSubcollections: include_subcollections !== false, library_type, library_id });
  const extraParams = {};
  if (q) Object.assign(extraParams, { q, qmode: resolvedQmode });
  if (resolvedTag) extraParams.tag = resolvedTag;
  const all = await fetchCollectionItems(scope.library, scope.keys, { extraParams });
  const { items: filtered, stats: addedStats } = filterItemsByAdded(all, addedFilter);
  if (addedFilter) filtered.sort((a, b) => (itemAddedMs(b) ?? -Infinity) - (itemAddedMs(a) ?? -Infinity));
  const items = filtered.slice(0, resolvedLimit);
  const notes = [];
  if (filtered.length > items.length) notes.push(`⚠️ ${filtered.length} items match; the first ${items.length} are listed — raise 'limit'.`);
  if (addedFilter) notes.push(...toNotes(addedFilterWarnings(addedStats, addedFilter)));
  if (fields && detail) notes.push("ℹ️ 'fields' given — 'detail' was ignored.");
  notes.push(...missingFieldNotes(fieldList, items));
  const out = {
    query: q,
    ...(q ? { qmode: resolvedQmode } : {}),
    collection: collectionRef(scope),
    ...(addedFilter ? { filter: filterJson(addedFilter) } : {}),
    count: items.length,
    total: filtered.length,
    items: items.map((it) => itemJson(it, { detail: detail || "summary", fields: fieldList })),
  };
  if (check_library_coverage) {
    const opts = {
      checkNoAttachment: check_no_attachment !== false,
      checkNoIndex: check_no_index !== false,
      checkPartial: check_partial !== false,
      checkImplausible: check_implausible !== false,
      stopAtFirstPartial: stop_at_first_partial !== false,
      scope: { library: scope.library, itemKeys: new Set(all.map((it) => it.key)) },
    };
    const completeness = await auditLibraryCompleteness(library_type, library_id, opts);
    out.coverageReport = formatCompletenessReport(completeness, opts);
  } else if (q) {
    notes.push(...toNotes(coverageNotCheckedReminder(resolvedQmode)));
  }
  if (notes.length) out.notes = notes;
  return jsonResult(out);
}

defineTool(
  "search_items",
  {
    title: "Search across Zotero libraries",
    description:
      "Search for items by text query, or list the items of a collection. By default, searches every library the API " +
      "key can access (My Library + every group) and tags each result with its " +
      "source library. Pass library_id (ID or name) to restrict to just one library, and collection (key, name or " +
      "path) to restrict to one collection — with its subcollections unless include_subcollections is false; with " +
      "collection, query is optional (without it: every item of the collection) and limit counts all results " +
      "together (default 100), with 'total' giving how many there are. When " +
      "qmode is 'everything', a free reminder is included noting that a relevant " +
      "document could be missing from these results entirely — either because it has " +
      "no attachment at all, or because its matching text falls outside what Zotero " +
      "indexed. Set check_library_coverage to true to actually verify this across the " +
      "searched scope (same as audit_index_coverage): items with no attachment, " +
      "attachments with no full-text index, and attachments only partially indexed — " +
      "all three checked by default, each can be turned off explicitly. Returns JSON: " +
      "{query, qmode, collection?, count, total?, items, notes, errors, coverageReport?}; item shape per 'detail' / 'fields'.",
    inputSchema: {
      query: z.string().trim().min(1).optional().describe("Search text (non-empty). Optional only with collection."),
      qmode: z
        .enum(["titleCreatorYear", "everything"])
        .optional()
        .describe("Search mode (default: titleCreatorYear)"),
      tag: z.string().trim().optional().describe("Filter results to items with this tag"),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Max results per library to return, must be a positive integer (default: 10). With collection: max results in all (default: 100)."),
      ...collectionParams,
      check_library_coverage: z
        .boolean()
        .optional()
        .describe(
          "If true, also audits the searched scope for full-text-search blind spots not just among " +
            "the matched results: items with no attachment at all, attachments with no full-text index, " +
            "attachments only partially indexed, and indexed attachments whose text is not the document's " +
            "real text (implausible). All four checked by default — see check_no_attachment / " +
            "check_no_index / check_partial / check_implausible to turn any off explicitly. Default: false."
        ),
      check_no_attachment: z
        .boolean()
        .optional()
        .describe("Only relevant when check_library_coverage is true. Include items with no attachment at all. Default: true."),
      check_no_index: z
        .boolean()
        .optional()
        .describe("Only relevant when check_library_coverage is true. Include attachments with no full-text index at all. Default: true."),
      check_partial: z
        .boolean()
        .optional()
        .describe("Only relevant when check_library_coverage is true. Include attachments that are only partially indexed. Default: true."),
      check_implausible: z
        .boolean()
        .optional()
        .describe(
          "Only relevant when check_library_coverage is true. Include indexed attachments whose text has few letters " +
            "or almost no common function words — 'fully indexed' but garbled (fonts without Unicode mapping, wrong " +
            "font encoding). Costs no extra requests. Default: true."
        ),
      stop_at_first_partial: z
        .boolean()
        .optional()
        .describe(
          "Only relevant when check_library_coverage is true. Stop checking further attachments once " +
            "one is found only partially indexed — the fix (raise Zotero's indexing limit, reindex) is " +
            "the same regardless of how many more are affected, so continuing is usually wasted API " +
            "calls. Never stops for a missing attachment or a missing index — only for a confirmed " +
            "partial one. Default: true. Set to false for the complete picture instead of just a yes/no."
        ),
      ...addedFilterParams,
      ...outputParams,
      ...libraryParams,
    },
  },
  async ({
    query,
    qmode,
    tag,
    limit,
    detail,
    fields,
    added_after,
    added_before,
    added_by,
    check_library_coverage,
    check_no_attachment,
    check_no_index,
    check_partial,
    check_implausible,
    stop_at_first_partial,
    collection,
    include_subcollections,
    library_type,
    library_id,
  }) => {
    if (collection !== undefined) {
      return searchInCollection({
        query, qmode, tag, limit, detail, fields, added_after, added_before, added_by,
        check_library_coverage, check_no_attachment, check_no_index, check_partial, check_implausible, stop_at_first_partial,
        collection, include_subcollections, library_type, library_id,
      });
    }
    if (include_subcollections !== undefined) throw new Error("'include_subcollections' needs 'collection'.");
    if (isBlank(query)) throw new Error("'query' must not be empty — give a search text, or a collection to list its items.");
    const q = requireNonBlank(query, "query");
    const resolvedLimit = resolveSearchLimit(limit);
    const resolvedTag = resolveSearchTag(tag);
    const resolvedQmode = qmode || "titleCreatorYear";

    const params = new URLSearchParams({
      q,
      qmode: resolvedQmode,
      format: "json",
      limit: String(resolvedLimit),
    });
    if (resolvedTag) params.set("tag", resolvedTag);

    // Validate the added-filter up front, before any network call.
    const addedFilter = resolveAddedFilter({ added_after, added_before, added_by });
    // The filter runs on the `limit` matches Zotero returns per library, so
    // ask for newest-added first — then a date-bounded filter sees the most
    // relevant matches instead of an arbitrary dateModified-ordered slice.
    if (addedFilter) {
      params.set("sort", "dateAdded");
      params.set("direction", "desc");
    }

    const fieldList = normalizeFieldList(fields);
    const { items: rawItems, errors } = await searchAcrossLibraries(params.toString(), library_type, library_id);
    const { items, stats: addedStats } = filterItemsByAdded(rawItems, addedFilter);

    const notes = [];
    if (addedFilter) {
      notes.push(
        `ℹ️ Filter (${describeAddedFilter(addedFilter)}) was applied to the ${rawItems.length} text match(es) ` +
          `Zotero returned (at most ${resolvedLimit} per library, newest-added first); ${items.length} passed.` +
          (anyLibraryHitLimit(rawItems, resolvedLimit)
            ? " Some libraries returned a full page, so older matches may exist beyond 'limit' — raise it, or use list_items_by_added."
            : "")
      );
      notes.push(...toNotes(addedFilterWarnings(addedStats, addedFilter)));
    }
    if (fields && detail) notes.push("ℹ️ 'fields' given — 'detail' was ignored.");
    notes.push(...missingFieldNotes(fieldList, items));

    const out = {
      query: q,
      qmode: resolvedQmode,
      ...(addedFilter ? { filter: filterJson(addedFilter) } : {}),
      count: items.length,
      items: items.map((it) => itemJson(it, { detail: detail || "summary", fields: fieldList })),
    };
    if (check_library_coverage) {
      const opts = {
        checkNoAttachment: check_no_attachment !== false,
        checkNoIndex: check_no_index !== false,
        checkPartial: check_partial !== false,
        checkImplausible: check_implausible !== false,
        stopAtFirstPartial: stop_at_first_partial !== false,
      };
      const completeness = await auditLibraryCompleteness(library_type, library_id, opts);
      out.coverageReport = formatCompletenessReport(completeness, opts);
    } else {
      notes.push(...toNotes(coverageNotCheckedReminder(resolvedQmode)));
    }
    if (notes.length) out.notes = notes;
    if (errors.length) out.errors = errors;
    return jsonResult(out);
  }
);

defineTool(
  "item_metadata",
  {
    title: "Get item metadata",
    description:
      "Get the metadata of one Zotero item. Default detail 'all': every non-empty field " +
      "Zotero stores for it (volume, pages, publisher, ISSN, extra, …, creators, tags, " +
      "collections, relations, dateAdded/dateModified) as 'data', and its 'meta'. Or 'summary', or " +
      "only chosen 'fields'. Where the collections' keys are shown (detail 'all', or 'collections' among the " +
      "fields), 'collectionPaths' gives each one's name and path. By default checks every accessible library until it finds " +
      "the item; pass library_id to skip straight to one library. Returns JSON: {item}.",
    inputSchema: {
      item_key: z.string().trim().min(1).describe("The Zotero item key (non-empty)"),
      ...outputParams,
      ...libraryParams,
    },
  },
  async ({ item_key, detail, fields, library_type, library_id }) => {
    const key = requireNonBlank(item_key, "item_key");
    const fieldList = normalizeFieldList(fields);
    const { data, library } = await fetchAcrossLibraries(`/items/${encodeURIComponent(key)}?format=json`, library_type, library_id);
    const inTrash = await trashNote(library.type, library.id, data);
    const item = { ...data, _library: library };
    const out = { item: itemJson(item, { detail: detail || "all", fields: fieldList }) };
    // the names and paths of its collections, where the answer shows the keys
    const colKeys = (data.data && Array.isArray(data.data.collections) && data.data.collections) || [];
    if (colKeys.length && (fieldList ? fieldList.includes("collections") : (detail || "all") === "all")) {
      const cols = new Map((await fetchCollections(library)).map((c) => [c.key, c]));
      out.item.collectionPaths = colKeys.map((k) => (cols.has(k) ? { key: k, name: cols.get(k).name, path: cols.get(k).path } : { key: k, name: null, path: null }));
    }
    const notes = [...(inTrash ? [inTrash] : []), ...(fields && detail ? ["ℹ️ 'fields' given — 'detail' was ignored."] : []), ...missingFieldNotes(fieldList, [item])];
    if (notes.length) out.notes = notes;
    return jsonResult(out);
  }
);

defineTool(
  "item_fulltext",
  {
    title: "Get item full text — whole, searched, or as an outline",
    description:
      "Text of a Zotero attachment (PDF or web snapshot). Pass the attachment's item key. " +
      "Without query/outline: Zotero's whole full-text index as plain text, prefixed with a one-line " +
      "indexing status (⚠️ partial index, ℹ️ complete, or ℹ️ extent unknown) — check it before treating " +
      "the text as complete; an index that doesn't read as language is preceded by a ⚠️ warning.\n" +
      "With 'query' or 'outline' the original file is downloaded and analysed (layout: columns, reading " +
      "order, footnotes, headings, tables, figures); if that isn't possible Zotero's index is used and " +
      "'notes' says why. Returns JSON. 'query' is an EXACT, case-insensitive word/phrase search (also " +
      "matches words split by a line-break hyphen): 0 hits means the phrase does not occur in the text — " +
      "it doesn't find synonyms. Each hit is a whole paragraph with at least one paragraph before and " +
      "after ('context', more on request), or with scope 'section' the whole chapter it belongs to. " +
      "'totalHits' and 'hitPages' always cover all hits. 'outline' gives the headings with the first " +
      "sentence after each, plus all detected tables/figures — use it to decide where to read. 'page' " +
      "restricts query/outline to those pages; alone it returns the text blocks of those pages.\n" +
      "Every block/element has a 'status' about its structure: 'original' (structure as in the source), " +
      "'inferred' (structure derived — e.g. a paragraph joined across a column or page break, or across line " +
      "breaks of Zotero's index; a heading found by its font; a table grid from aligned text; a figure area from " +
      "drawn lines; check with get_document_element's image), 'unidentified' (an element with no interpretation, " +
      "e.g. a page without a text layer). Blocks, and elements with text, also have a 'textSource' saying where " +
      "the characters come from: 'original' (the source's own text), 'ocr' (an OCR text layer — may contain " +
      "recognition errors), 'repaired' (decoded from glyph ids, see below), 'image-only' (mostly undecodable " +
      "characters — read it from the page image, never quote it), 'zotero-index' (Zotero's text index, origin " +
      "unknown). Check a quote against the page image unless textSource is 'original'. Every block/element/hit carries 'page' — how to cite it: " +
      "'p. 12' / 'p. iv' / 'p. IV' / 'p. A-3' (one printed page; case matters), 'pp. 12–13' for a paragraph over a page " +
      "break (the link opens its first page; its 'parts' give each page's text with its own 'p.' page and link — cite " +
      "a quote from one part with that part's page), or 'pos. 3' (3rd page of the " +
      "file, where no printed number exists, e.g. a cover) — and 'link', a zotero:// link that opens that " +
      "page (the space after 'p.', 'pp.' and 'pos.' is a no-break space, U+00A0, so the number never wraps away from it); copy both unchanged into a citation. Web snapshots have neither. Text is normalized: accents that older PDFs store next to the letter " +
      "are put back on it (J ́erˆome -> Jérôme), ligatures are split (ﬁ -> fi). Document-level messages " +
      "(partial index, missing file, …) are always in 'notes'. The layout analysis checks itself: a contradiction " +
      "(text in the PDF but no paragraph, running text read as a table or figure) is reported in 'notes' with the " +
      "element responsible; if the file yields no paragraph although Zotero's index has text, the index is used. " +
      "The text itself is checked too: pages whose characters are mostly control codes (fonts without Unicode " +
      "mapping, e.g. Type 3 bitmap fonts) are reported as having no usable text layer, a text with few letters or " +
      "almost no common function words as garbled (wrong font encoding), and an OCR text layer as such — these are " +
      "defects of the PDF, not of the analysis; read such pages from the page image. One defect is repaired: fonts " +
      "that give only glyph ids (no Unicode mapping) but follow TrueType's standard glyph order are decoded for " +
      "printable ASCII when the result clearly reads as language — their blocks have textSource 'repaired', a note names " +
      "the fonts, and their other glyphs (dashes, quotation marks, accents) appear as U+FFFD. Zotero's index is never " +
      "decoded: without query/outline a garbled index opens with a ⚠️ warning instead of the indexing status.",
    inputSchema: {
      item_key: z
        .string()
        .trim()
        .min(1)
        .describe(
          "Attachment key — or a parent item's key: then its PDF/web-page attachment is used; for a book section " +
            "without its own file, the book's file is used, narrowed to the chapter (page range, else its title)."
        ),
      query: z
        .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)])
        .optional()
        .describe("Exact word or phrase, or a list of them (any of them matches)."),
      context: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Paragraphs before and after each hit; at least 1 (default 1)."),
      scope: z
        .enum(["paragraph", "section"])
        .optional()
        .describe("'paragraph' (default): hit + context. 'section': the whole chapter of each hit."),
      max_hits: z.number().int().positive().optional().describe("Hits to return in full (default 10); totalHits counts all."),
      outline: z.boolean().optional().describe("Return the document outline (headings, first sentences, tables/figures)."),
      page: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Only these pages: 'p. 12', '12', 'p. iv', 'p. A-3', 'pos. 3', a range ('p. 12–14', 'pp. A-1–A-5', 'pos. 2-4') or a page link " +
            "from an earlier result. A printed number that occurs on several pages names all of them (each " +
            "result has its own link; use 'pos. N' or the link to pick one)."
        ),
      source: z
        .enum(["auto", "file", "index"])
        .optional()
        .describe("'auto' (default): original file if possible, else Zotero's index. 'file' or 'index' to force one."),
      ...libraryParams,
    },
  },
  async ({ item_key, query, context, scope, max_hits, outline, page, source, library_type, library_id }) => {
    const target = await resolveReadable(item_key, library_type, library_id);
    if (query === undefined && !outline && page === undefined && !target.chapter && target.attachmentKey === item_key.trim()) {
      const result = await resolveFullText(item_key, library_type, library_id);
      const text = formatFullTextResult(result, item_key);
      return { content: [{ type: "text", text: target.notes.length ? `${target.notes.join("\n")}\n\n${text}` : text }] };
    }
    const key = target.attachmentKey;
    const loaded = await loadDocument(key, pinnedLibrary(target.library).library_type, pinnedLibrary(target.library).library_id, { source: source || "auto" });
    const notes = [...target.notes, ...loaded.notes];
    let doc = loaded.doc;
    if (page !== undefined) {
      const r = resolvePages(doc, page, { attachmentKey: key });
      if (r.ambiguous.length) notes.push(`ℹ️ ${r.ambiguous.map((l) => `"${l}"`).join(", ")} is printed on several pages — all of them are used; each result has its own link.`);
      if (target.chapter) notes.push("ℹ️ 'page' given — the book is read at those pages, not narrowed to the chapter.");
      doc = restrictToPositions(doc, r.positions, `page ${page}`);
    } else if (target.chapter) doc = narrowToChapter(doc, target.chapter, notes);
    if (query === undefined && !outline && page !== undefined) {
      const out = { ...documentHead(key, loaded.library, doc), part: doc.part, blocks: doc.blocks.map(blockJson) };
      const conv = withPages(out, doc, key, loaded.library);
      if (conv.usedPos) notes.push(POS_NOTE);
      if (notes.length) conv.value.notes = notes;
      return jsonResult(conv.value);
    }
    if (query === undefined && !outline) {
      // plain text of the resolved item (e.g. a chapter read from its book)
      const text = doc.blocks.map((b) => b.text).join("\n\n");
      return { content: [{ type: "text", text: `${notes.join("\n")}\n\n${text}` }] };
    }
    const out = documentHead(key, loaded.library, doc);
    if (target.resolvedFrom) out.resolvedFrom = target.resolvedFrom;
    if (doc.part) out.part = doc.part;
    if (outline) out.outline = outlineDocument(doc);
    if (query !== undefined) {
      const terms = Array.isArray(query) ? query : [query];
      const r = searchDocument(doc, terms, { context: context ?? 1, scope: scope || "paragraph", maxHits: max_hits ?? 10 });
      if (r.notes) notes.push(...r.notes);
      delete r.notes;
      Object.assign(out, { query: terms }, r);
    }
    const conv = withPages(out, doc, key, loaded.library);
    if (conv.usedPos || (out.hitPages || []).some((p) => p.startsWith("pos."))) notes.push(POS_NOTE);
    if (notes.length) conv.value.notes = notes;
    return jsonResult(conv.value);
  }
);

defineTool(
  "get_document_element",
  {
    title: "Show a table/figure of a document, or a whole page, as evidence",
    description:
      "Evidence for item_fulltext results. With element_id (from item_fulltext's outline): the element " +
      "as JSON (kind, status, caption if one is next to it, table rows, text inside a figure) plus an " +
      "image of exactly that area rendered from the original PDF. With page ('p. 12', 'p. iv', 'pos. 3' or a " +
      "page link from an earlier result): an image of that whole page — to check reading order, columns or " +
      "a table; a printed number that occurs on several pages renders each of them (at most 4), every image " +
      "with its own 'page' and 'link'. Images cost " +
      "tokens (about width×height/750), so ask only for what you need to check. Web snapshots have no " +
      "pages and no rendering; their tables/images are already exact ('original').",
    inputSchema: {
      attachment_key: z.string().trim().min(1).describe("The Zotero attachment item key"),
      element_id: z.string().trim().min(1).optional().describe("e.g. 'e3' from item_fulltext's outline"),
      page: z.string().trim().min(1).optional().describe("'p. 12', 'p. iv', 'p. A-3', 'pos. 3' or a page link — render the whole page"),
      ...libraryParams,
    },
  },
  async ({ attachment_key, element_id, page, library_type, library_id }) => {
    if ((element_id === undefined) === (page === undefined)) {
      throw new Error("Pass exactly one of 'element_id' or 'page'.");
    }
    const target = await resolveReadable(attachment_key, library_type, library_id);
    const key = target.attachmentKey;
    const pinned = pinnedLibrary(target.library);
    const loaded = await loadDocument(key, pinned.library_type, pinned.library_id, { source: "file" });
    const { doc, handle, library } = loaded;
    const notes = [...target.notes, ...loaded.notes];
    const out = documentHead(key, library, doc);
    const content = [];
    if (element_id !== undefined) {
      const el = doc.elements.find((e) => e.id === element_id);
      if (!el) throw new Error(`No element '${element_id}' in this document — item_fulltext with outline: true lists them.`);
      out.element = el;
      if (handle && el.box && el.position !== undefined) {
        const img = await renderRegion(handle, el.position, el.box);
        out.evidence = { kind: "rendered area of the original page", width: img.width, height: img.height, position: el.position };
        content.push(imageBlock(img.png));
      } else {
        notes.push("ℹ️ No image: this element comes from a web snapshot (already exact) or has no area.");
      }
    } else {
      if (!handle) throw new Error("Pages can only be rendered for PDFs.");
      const r = resolvePages(doc, page, { attachmentKey: key });
      const MAX_RENDER = 4;
      if (r.ambiguous.length) notes.push(`ℹ️ ${r.ambiguous.map((l) => `"${l}"`).join(", ")} is printed on several pages — each is rendered.`);
      if (r.positions.length > MAX_RENDER) notes.push(`⚠️ ${r.positions.length} pages match; the first ${MAX_RENDER} are rendered — narrow 'page'.`);
      out.evidence = [];
      for (const position of r.positions.slice(0, MAX_RENDER)) {
        const img = await renderRegion(handle, position, null);
        out.evidence.push({ kind: "rendered page", width: img.width, height: img.height, position });
        content.push(imageBlock(img.png));
      }
    }
    const conv = withPages(out, doc, key, library);
    if (conv.usedPos) notes.push(POS_NOTE);
    if (notes.length) conv.value.notes = notes;
    return { content: [{ type: "text", text: JSON.stringify(conv.value) }, ...content] };
  }
);

defineTool(
  "get_annotations",
  {
    title: "Get PDF annotations (highlights + notes)",
    description:
      "Fetch all highlights and margin notes (annotations) belonging to a specific " +
      "Zotero PDF ATTACHMENT item. Important: pass the attachment's item key (the PDF " +
      "item itself), not the parent bibliographic item's key. By default checks every " +
      "accessible library. Counts the annotations first (Zotero's Total-Results header) and " +
      "then fetches all of them, 100 per request. If Zotero doesn't report a count, it fetches " +
      "at most max_annotations (default 500) and asks whether to continue if more may exist. " +
      "Returns JSON: {library, attachmentKey, status, notes, annotations}. Each annotation has " +
      "key, annotationType, 'page' (how to cite it: 'p. 345' / 'p. iv' / 'p. A-3' from Zotero's page label, or 'pos. N' — " +
      "the N-th page of the file — where the label is no page number), 'link' (zotero:// link that opens " +
      "the annotation; copy 'page' and 'link' unchanged into a citation), annotationColor, annotationText, annotationComment, " +
      "tags, dateAdded, createdByUser (Zotero's names) — " +
      "absent values are left out. Annotations are in document order. Read 'notes' first: " +
      "they say whether the list is complete and, if not, how to continue.",
    inputSchema: {
      attachment_key: z.string().trim().min(1).describe("The Zotero item key of the PDF attachment, non-empty (e.g. 'QRVTK22D')"),
      start: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Offset to start from — use the value a previous INCOMPLETE result told you to continue at. Default: 0."),
      max_annotations: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Safety cap, only used when Zotero reports no total: fetch at most this many annotations. " +
            "Default: 500. When Zotero reports a total, exactly that many are fetched and this is ignored."
        ),
      ...libraryParams,
    },
  },
  async ({ attachment_key, start, max_annotations, library_type, library_id }) => {
    const result = await fetchAllAnnotations(attachment_key, library_type, library_id, {
      start: resolveNonNegativeInt(start, "start", 0),
      maxAnnotations: max_annotations === undefined ? DEFAULT_MAX_ANNOTATIONS : max_annotations,
    });
    const { library } = result;
    // the trash rule: an attachment that counts as in the trash has its
    // annotations count as in the trash too — none are listed, with a note
    const attachment = await singleFetch(library.type, library.id, `/items/${encodeURIComponent(attachment_key.trim())}?format=json`);
    const attachmentInTrash = await trashNote(library.type, library.id, attachment);
    const annotations = attachmentInTrash ? [] : result.annotations;
    annotations.sort((a, b) => {
      const sa = a.data.annotationSortIndex || "";
      const sb = b.data.annotationSortIndex || "";
      return sa.localeCompare(sb);
    });
    const status = {
      complete: result.complete,
      stopReason: result.stopReason,
      fetched: annotations.length,
      start: result.start,
    };
    if (result.total !== null && !attachmentInTrash) status.total = result.total;
    if (result.nextStart !== null && !attachmentInTrash) status.nextStart = result.nextStart;
    if (result.headerIssue && !attachmentInTrash) status.countIssue = result.headerIssue;
    const out = {
      library: libraryRef(library),
      attachmentKey: attachment_key.trim(),
      status,
      notes: attachmentInTrash ? [] : toNotes(annotationFetchStatus(result, attachment_key.trim())),
      annotations: annotations.map((a) => annotationJson(a, { library, attachmentKey: attachment_key.trim() })),
    };
    if (attachmentInTrash) {
      out.notes.push(attachmentInTrash, "ℹ️ Its annotations count as in the trash too and are not listed.");
    } else if (annotations.length === 0) {
      out.notes.push("ℹ️ No annotations: either there are none, or this key isn't a PDF attachment (try get_children first).");
    }
    return jsonResult(out);
  }
);

defineTool(
  "get_children",
  {
    title: "List all children of a Zotero item",
    description:
      "List all child items (attachments, notes, annotations) of a given Zotero item " +
      "key. Useful for figuring out which key to pass to get_annotations. By default " +
      "checks every accessible library. Returns JSON: {library, parentKey, count, children: " +
      "[{key, itemType, title?, contentType?, filename?, linkMode?, annotationType?, notePreview?}]}. " +
      "At most 100 children are listed.",
    inputSchema: {
      item_key: z.string().trim().min(1).describe("The Zotero item key to inspect (non-empty)"),
      ...libraryParams,
    },
  },
  async ({ item_key, library_type, library_id }) => {
    const key = requireNonBlank(item_key, "item_key");
    const { data: raw, library } = await fetchAcrossLibraries(
      `/items/${encodeURIComponent(key)}/children?format=json&limit=100`,
      library_type,
      library_id
    );
    const notes = [];
    if (raw.length >= 100) notes.push("⚠️ Only the first 100 children are listed.");
    // the trash rule: the children of an item that counts as in the trash
    // count as in the trash too — none are listed, with a note
    const parent = await singleFetch(library.type, library.id, `/items/${encodeURIComponent(key)}?format=json`);
    const parentInTrash = await trashNote(library.type, library.id, parent);
    let children;
    if (parentInTrash) {
      children = [];
      notes.push(parentInTrash, "ℹ️ Its child items count as in the trash too and are not listed.");
    } else {
      children = (await withoutTrash(library.type, library.id, raw, [parent])).kept;
    }
    const out = { library: libraryRef(library), parentKey: key, count: children.length, children: children.map(childJson) };
    if (notes.length) out.notes = notes;
    return jsonResult(out);
  }
);

defineTool(
  "list_items_by_added",
  {
    title: "List items by date added / added by",
    description:
      "List items filtered by when they were added to Zotero and/or who added them, newest-added first — " +
      "no text query needed (e.g. 'everything added to DarTwin since Monday', 'what did anna add in " +
      "September'). Zotero's API can't filter on these server-side, so this walks each library sorted by " +
      "dateAdded and stops as soon as it passes added_after; a user-only filter with no added_after scans " +
      "the whole library. By default checks every accessible library; pass library_id (ID or name) to scope to one, " +
      "or collection (key, name or path; with its subcollections unless include_subcollections is false) to list only " +
      "that collection's items. " +
      "Warnings are included whenever something could make the result incomplete (items without a " +
      "dateAdded, 'added by' not reported by Zotero, the limit being reached). Returns JSON: " +
      "{filter, libraries: [{library, count, limitReached, items, notes}], errors}; item shape per " +
      "'detail' (default 'summary') / 'fields'.",
    inputSchema: {
      ...addedFilterParams,
      item_type: z
        .string()
        .trim()
        .optional()
        .describe(
          "Optional Zotero itemType filter using Zotero's search syntax, e.g. 'journalArticle', " +
            "'book || bookSection', '-attachment'. Applied server-side."
        ),
      top_level_only: z
        .boolean()
        .optional()
        .describe("Only top-level items (no attachments/notes/annotations as separate rows). Default: true."),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Max matches to return per library (default: 25)."),
      ...collectionParams,
      ...outputParams,
      ...libraryParams,
    },
  },
  async ({ added_after, added_before, added_by, item_type, top_level_only, limit, detail, fields, collection, include_subcollections, library_type, library_id }) => {
    const filter = resolveAddedFilter({ added_after, added_before, added_by });
    const resolvedLimit = limit === undefined ? 25 : resolveSearchLimit(limit);
    const itemType = typeof item_type === "string" && item_type.trim() !== "" ? item_type.trim() : undefined;
    const fieldList = normalizeFieldList(fields);
    if (collection === undefined && include_subcollections !== undefined) throw new Error("'include_subcollections' needs 'collection'.");
    if (collection !== undefined) {
      const scope = await resolveCollection(collection, { includeSubcollections: include_subcollections !== false, library_type, library_id });
      const all = await fetchCollectionItems(scope.library, scope.keys, {
        extraParams: itemType ? { itemType } : {},
        topLevelOnly: top_level_only !== false,
      });
      const { items: matched, stats } = filterItemsByAdded(all, filter);
      matched.sort((a, b) => (itemAddedMs(b) ?? -Infinity) - (itemAddedMs(a) ?? -Infinity));
      const hitLimit = matched.length > resolvedLimit;
      const result = { libraries: [{ library: scope.library, items: matched.slice(0, resolvedLimit), stats, hitLimit }], errors: [] };
      const out = { collection: collectionRef(scope), ...listByAddedJson(result, filter, { detail: detail || "summary", fields: fieldList, limit: resolvedLimit }) };
      const missing = missingFieldNotes(fieldList, result.libraries[0].items);
      if (missing.length) out.notes = missing;
      return jsonResult(out);
    }
    const result = await listItemsByAdded(filter, {
      library_type,
      library_id,
      itemType,
      topLevelOnly: top_level_only !== false,
      limit: resolvedLimit,
    });
    const out = listByAddedJson(result, filter, { detail: detail || "summary", fields: fieldList, limit: resolvedLimit });
    const missing = missingFieldNotes(fieldList, result.libraries.flatMap((l) => l.items));
    if (missing.length) out.notes = missing;
    return jsonResult(out);
  }
);

defineTool(
  "list_item_fields",
  {
    title: "List Zotero item fields",
    description:
      "Which fields exist — to build a 'fields' request for search_items, list_items_by_added or " +
      "item_metadata. Without item_type: all item types and all field names. With item_type: the fields " +
      "and creator roles that type has, in Zotero's order. Names are Zotero's technical names; pass a " +
      "locale (e.g. 'de-DE') to also get Zotero's display names in that language. Returns JSON.",
    inputSchema: {
      item_type: z.string().trim().min(1).optional().describe("A Zotero item type, e.g. 'journalArticle', 'book', 'standard'."),
      locale: z
        .string()
        .trim()
        .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/)
        .optional()
        .describe("Optional, e.g. 'de-DE': include Zotero's display names in that language."),
    },
  },
  async ({ item_type, locale }) => {
    const q = (extra) => {
      const params = new URLSearchParams(extra);
      if (locale) params.set("locale", locale);
      const s = params.toString();
      return s ? `?${s}` : "";
    };
    const shape = (list, key) => (locale ? list.map((e) => ({ [key]: e[key], localized: e.localized })) : list.map((e) => e[key]));
    if (item_type) {
      const [fieldsList, creatorTypes] = await Promise.all([
        schemaFetch(`/itemTypeFields${q({ itemType: item_type })}`),
        schemaFetch(`/itemTypeCreatorTypes${q({ itemType: item_type })}`),
      ]);
      return jsonResult({
        itemType: item_type,
        ...(locale ? { locale } : {}),
        fields: shape(fieldsList, "field"),
        // the primary creator type first, the others by name — the Web API's
        // order; the local API gives another one
        creatorTypes: shape([...creatorTypes.slice(0, 1), ...creatorTypes.slice(1).sort((x, y) => x.creatorType.localeCompare(y.creatorType))], "creatorType"),
        alsoAccepted: { computed: Object.keys(COMPUTED_FIELDS), meta: "any meta property Zotero returns, e.g. numChildren, parsedDate, creatorSummary" },
      });
    }
    const [types, allFields] = await Promise.all([schemaFetch(`/itemTypes${q({})}`), schemaFetch(`/itemFields${q({})}`)]);
    return jsonResult({
      ...(locale ? { locale } : {}),
      itemTypes: shape(types, "itemType"),
      fields: shape(allFields, "field"),
      alsoAccepted: { computed: Object.keys(COMPUTED_FIELDS), meta: "any meta property Zotero returns, e.g. numChildren, parsedDate, creatorSummary" },
    });
  }
);

defineTool(
  "audit_index_coverage",
  {
    title: "Audit full-text search completeness",
    description:
      "Checks the given scope for full-text-search blind spots: items with no attachment at all, " +
      "attachments with no full-text index, attachments only partially indexed, and indexed " +
      "attachments whose text is implausible (few letters or almost no common function words: " +
      "'fully indexed' but not the document's real text). All four checked by default — pass " +
      "check_no_attachment / check_no_index / check_partial / check_implausible as false to " +
      "turn any off explicitly. Independent of any search query — this is what catches a document " +
      "that would be silently missing from qmode='everything' search results, which no per-search " +
      "check can detect on its own. By default audits every accessible library; pass library_id (ID or name) to " +
      "scope to just one, or collection (key, name or path; with its subcollections unless include_subcollections " +
      "is false) to audit only that collection's items. By default stops checking further attachments once one is found only " +
      "partially indexed (the fix is the same regardless of how many more are affected) — never " +
      "stops for a missing attachment or a missing index, only for a confirmed partial one. Set " +
      "stop_at_first_partial to false for the complete picture instead.",
    inputSchema: {
      check_no_attachment: z.boolean().optional().describe("Include items with no attachment at all. Default: true."),
      check_no_index: z.boolean().optional().describe("Include attachments with no full-text index at all. Default: true."),
      check_partial: z.boolean().optional().describe("Include attachments that are only partially indexed. Default: true."),
      check_implausible: z
        .boolean()
        .optional()
        .describe("Include indexed attachments whose text is implausible (fonts without Unicode mapping, wrong font encoding). Costs no extra requests. Default: true."),
      stop_at_first_partial: z
        .boolean()
        .optional()
        .describe(
          "Stop checking further attachments once one is found only partially indexed. Never stops " +
            "for a missing attachment or a missing index. Default: true. Set to false for the " +
            "complete picture across the whole scope."
        ),
      ...collectionParams,
      ...libraryParams,
    },
  },
  async ({ check_no_attachment, check_no_index, check_partial, check_implausible, stop_at_first_partial, collection, include_subcollections, library_type, library_id }) => {
    const opts = {
      checkNoAttachment: check_no_attachment !== false,
      checkNoIndex: check_no_index !== false,
      checkPartial: check_partial !== false,
      checkImplausible: check_implausible !== false,
      stopAtFirstPartial: stop_at_first_partial !== false,
    };
    if (collection === undefined && include_subcollections !== undefined) throw new Error("'include_subcollections' needs 'collection'.");
    let head = "";
    if (collection !== undefined) {
      const scope = await resolveCollection(collection, { includeSubcollections: include_subcollections !== false, library_type, library_id });
      const items = await fetchCollectionItems(scope.library, scope.keys);
      opts.scope = { library: scope.library, itemKeys: new Set(items.map((it) => it.key)) };
      head =
        `Scope: collection '${scope.collection.path}' (key ${scope.collection.key}, ${scope.library.name || `${scope.library.type}/${scope.library.id}`}), ` +
        `${scope.includeSubcollections ? `with its subcollections (${scope.keys.length} collection${scope.keys.length === 1 ? "" : "s"})` : "without subcollections"}, ${items.length} top-level items.\n\n`;
    }
    const completeness = await auditLibraryCompleteness(library_type, library_id, opts);
    return { content: [{ type: "text", text: head + formatCompletenessReport(completeness, opts) }] };
  }
);

// ---------------------------------------------------------------------------
// Text-layer assessment: 'text:' tags and notes for many PDFs, as background
// jobs (jobs.js, assess.js, zotero-write.js)
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
// Zotero's data folder (its 'storage' holds the files): set by the installer,
// else Zotero's default.
const ZOTERO_DATA_DIR = process.env.ZOTERO_DATA_DIR || join(homedir(), "Zotero");

// The file of an attachment for the assessment: {bytes, source: 'local' |
// 'download'} or {unavailable: reason}. From Zotero's local storage when it
// is there with Zotero's MD5, else downloaded — never from a cache, so every
// run analyses the file as it is now. zotero(fn): the Zotero slots
// (jobs.js) — only the download takes one.
async function assessmentFile(att, zotero = (fn) => fn()) {
  const d = att.data || {};
  if (d.filename && /^[A-Z0-9]{8}$/.test(att.key)) {
    const local = join(ZOTERO_DATA_DIR, "storage", att.key, d.filename);
    if (existsSync(local)) {
      const bytes = readFileSync(local);
      if (!d.md5 || createHash("md5").update(bytes).digest("hex") === d.md5) return { bytes, source: "local" };
    }
  }
  const f = await zotero(() => fetchAttachmentFile(att.key, att.library.type, att.library.id, { cache: false }));
  if (f.unavailable) return { unavailable: f.unavailable };
  return { bytes: f.bytes, source: "download" };
}

// The PDF attachments of an assessment job's input, in one library, and the
// MCP's notes for them: {attachments: [{key, library, data}], markers:
// attachment key → marker of the MCP's note (with the MD5 of the file it was
// written for and the note's key)}. input: {library: {type: "group"|"user",
// id}, itemKeys?, collection?, tag?, all?}. zotero(fn) runs each request in
// one of the Zotero slots, so independent requests run in parallel.
// A PDF without a parent item (standalone) is handed on — the job reports and
// skips it. An item key the library doesn't have fails the job. Items that
// count as in the trash are left out (the trash rule), an item key of such an
// item too.
//
// Decision: only what the input names is fetched —
//   item keys: /items?itemKey=… (50 keys per request, without annotations,
//     every page); an attachment is taken as it is, a parent item stands for
//     its PDF attachments;
//   collection: its top-level items; tag: the items carrying it;
//   then /items/<parent>/children once per parent: the PDFs of a parent named
//     in the input, and the MCP's note next to each PDF;
//   all: the library's attachments and notes as listings.
// Why: listing the whole library costs about 45 s on DarTwin (1151
//   attachments in 12 pages, 638 notes in 7, one page after another) also for
//   20 keys; by key, 20 PDFs take about 3 s, 100 about 6 s (Web API).
// Alternatives: (a) list the whole library and filter — see Why; (b) one
//   request per item key — 20 requests where one does.
// Decision: itemKey asks with itemType=-annotation and reads every page.
// Why: the local API also returns the annotations of the attachments named
//   (20 keys → 51 items), the Web API only the keys named; with one page of
//   100, named keys could drop off and be reported as missing.
const ITEM_KEYS_PER_REQUEST = 50; // Zotero Web API v3: itemKey takes up to 50 keys
// Decision: above NOTES_LISTING_FROM_PARENTS parents, the MCP's notes come
//   from the library's note listing (its pages in parallel), and /children is
//   asked only for parents whose PDFs are needed.
// Why: /children costs ~0.11 s per parent with 4 slots (40 parents 4.0–5.2 s,
//   99 parents 10.3 s); 100 keys with the note listing (638 notes, 7 pages)
//   took 5.7–6.1 s in all — break-even about 50 parents (DarTwin, Web API,
//   2026-11-30). A library with many more notes shifts it: the listing grows
//   with the notes, /children doesn't.
// Alternatives: (a) always /children — grows with the input; (b) always the
//   note listing — a fixed cost even for a handful of keys.
const NOTES_LISTING_FROM_PARENTS = 50;
// A PDF the assessment can read: a stored PDF attachment (not a link to a
// web page).
const isAssessablePdf = (it) => it.data && it.data.itemType === "attachment" && it.data.contentType === "application/pdf" && it.data.linkMode !== "linked_url";
async function assessmentAttachments({ library, itemKeys, collection, tag, all }, zotero = (fn) => fn()) {
  // library.type is "group"/"user" (as the tools and zotero-write.js take it); the
  // URL paths of this file use "groups"/"users"
  const type = normalizeType(library.type);
  const { id } = library;
  const get = (path, opts) => zotero(() => singleFetch(type, id, path, opts));
  // All pages of a listing. Decision: the first page gives the total
  // (Total-Results), the other pages are then fetched in parallel through the
  // slots; without the header, page by page. Why: one page after another,
  // DarTwin's attachments took 32.5 s; in parallel the whole listing (`all`)
  // takes about 11 s (Web API). Alternative: page by page always — see Why.
  const paged = async (path) => {
    const url = (start) => `${path}${path.includes("?") ? "&" : "?"}format=json&limit=100&start=${start}`;
    const first = await get(url(0), { withTotal: true });
    const out = [...first.data];
    if (first.total !== null) {
      const starts = [];
      for (let start = 100; start < first.total; start += 100) starts.push(start);
      for (const page of await Promise.all(starts.map((st) => get(url(st))))) out.push(...page);
      return out;
    }
    for (let start = 100, last = first.data; last.length === 100; start += 100) {
      last = await get(url(start));
      out.push(...last);
    }
    return out;
  };
  const markersOf = (notes, markers) => {
    for (const n of notes) {
      if (!n.data || n.data.itemType !== "note") continue;
      const m = parseMarker(n.data.note);
      if (m && !markers.has(m.attachmentKey)) markers.set(m.attachmentKey, { ...m, noteKey: n.key });
    }
    return markers;
  };
  const hand = (list) => list.map((a) => ({ key: a.key, library, data: a.data }));
  const trash = await zotero(() => trashOf(type, id));
  const notTrashed = (list) => list.filter((it) => !trashReason(trash, it));

  if (all) {
    const [atts, notes] = await Promise.all([paged("/items?itemType=attachment"), paged("/items?itemType=note")]);
    return { attachments: hand(notTrashed(atts.filter(isAssessablePdf))), markers: markersOf(notTrashed(notes), new Map()) };
  }

  const named = [];
  const keys = [...new Set((itemKeys || []).map((k) => requireNonBlank(k, "item key")))];
  const batches = [];
  for (let i = 0; i < keys.length; i += ITEM_KEYS_PER_REQUEST) batches.push(keys.slice(i, i + ITEM_KEYS_PER_REQUEST));
  // itemType=-annotation: the local API also returns the annotations of the
  // attachments named (20 keys gave 51 items), the Web API only the keys
  // named — both now give the same, and every page is read
  for (const items of await Promise.all(batches.map((b) => paged(`/items?itemKey=${b.map(encodeURIComponent).join(",")}&itemType=-annotation`)))) named.push(...items);
  const missing = keys.filter((k) => !named.some((it) => it.key === k) && !trash.keys.has(k));
  if (missing.length) throw new Error(`Not in library ${id}: ${missing.join(", ")}.`);
  // collection: one key, or several (a collection with its subcollections)
  for (const ck of [].concat(collection || [])) named.push(...(await paged(`/collections/${encodeURIComponent(ck)}/items/top`)));
  if (tag) named.push(...(await paged(`/items?tag=${encodeURIComponent(tag)}`)));

  const pdfs = new Map(); // key → item
  const parentsWanted = new Set(); // parents named in the input: all their PDFs
  for (const it of notTrashed(named)) {
    const d = it.data || {};
    if (d.itemType === "attachment") {
      if (isAssessablePdf(it)) pdfs.set(it.key, it);
    } else if (d.itemType !== "note" && d.itemType !== "annotation") parentsWanted.add(it.key);
  }
  // children once per parent: PDFs of the parents named, notes for every
  // PDF — or, for many parents, the notes from the library's note listing
  // (a few pages in parallel) and children only where PDFs are needed
  const parents = new Set(parentsWanted);
  for (const it of pdfs.values()) if (it.data.parentItem) parents.add(it.data.parentItem);
  const listNotes = parents.size > NOTES_LISTING_FROM_PARENTS;
  const markers = new Map();
  const [notes] = await Promise.all([
    listNotes ? paged("/items?itemType=note") : null,
    ...[...parents]
      .filter((p) => !listNotes || parentsWanted.has(p))
      .map(async (p) => {
        const children = notTrashed(await paged(`/items/${encodeURIComponent(p)}/children`));
        if (parentsWanted.has(p)) for (const c of children) if (isAssessablePdf(c)) pdfs.set(c.key, c);
        if (!listNotes) markersOf(children, markers);
      }),
  ]);
  if (notes) markersOf(notTrashed(notes), markers);
  return { attachments: hand(notTrashed([...pdfs.values()])), markers };
}

// The one job manager of this MCP, created on first use, wired to the
// listing, file, index and write functions of this file.
let jobManager = null;
function jobs() {
  if (!jobManager) {
    const build = buildInfo(HERE);
    jobManager = createJobManager({
      dir: CACHE_DIR,
      deps: {
        listAttachments: assessmentAttachments,
        getFile: assessmentFile,
        getIndex: async (att) => {
          const r = await resolveFullText(att.key, att.library.type, att.library.id);
          return r.status === "content" ? r.content : null;
        },
        writer: createWriter({ apiKey: API_KEY, commit: build.commit }),
        build,
        fingerprint: analysisFingerprint,
      },
    });
  }
  return jobManager;
}

defineTool(
  "assess_attachments",
  {
    title: "Assess the text layer of PDF attachments (background job)",
    description:
      "Checks the text layer of PDF attachments and records the result in Zotero: one 'text:' tag per page class " +
      "found (text:plausible, text:ocr, text:repaired, text:image-only; text:garbled when the whole text fails the " +
      "language test; text:no-file, text:error), a tag MCP-build:<commit> naming the build, and — only when there is " +
      "a finding — a note under the parent item (page ranges per class, characters not repaired, Zotero's index, " +
      "what to do). Other tags and notes are never touched; a note someone edited is not overwritten. The input is " +
      "split into one unit per PDF; the job runs in the background and this call returns at once with its job id — " +
      "follow it with assessment_job. dryRun (default true) analyses and reports what would be written, writing " +
      "nothing. A writing run (dryRun false) needs ZOTERO_WRITE=true, a key with write access and code that is in git. " +
      "Attachments assessed by another build are not re-assessed without asking: the job then reports " +
      "'needsDecision' — ask the user, then assessment_job action 'decide'. Each PDF is read afresh (local Zotero " +
      "storage, else download), never from a cache.",
    inputSchema: {
      library_id: z.string().describe("The library to assess: its ID or name (list_libraries), e.g. '6606399' or 'DarTwin'. Required: a job works in one library."),
      library_type: z.enum(["user", "group"]).optional().describe("Default: inferred from library_id."),
      item_keys: z.array(z.string()).optional().describe("Items or attachments to assess (parent items: their PDF attachments)."),
      collection: z
        .string()
        .optional()
        .describe("A collection of this library — key, name or path ('Parent/Child'), case-insensitive: the PDFs of its items."),
      include_subcollections: z.boolean().optional().describe("With collection: also the items of all its subcollections, at every depth. Default: true."),
      tag: z.string().optional().describe("A tag: the PDFs of the items (or attachments) carrying it."),
      all: z.boolean().optional().describe("Every PDF attachment of the library."),
      dryRun: z.boolean().optional().describe("Analyse and report only, write nothing. Default: true."),
      concurrency: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          "Worker threads for the analysis: from 1 to the machine's physical CPU cores (assessment_job status reports them " +
            "as physicalCores and the limit as maxConcurrency; logical cores if the physical ones can't be found out). Each " +
            "worker analyses one PDF at a time on one core, so more workers than physical cores only share cores — higher " +
            "values are refused. Default: ZOTERO_CONCURRENCY, else 2. Zotero requests are limited separately to 4 at a time " +
            "(Zotero's rule), however many workers run."
        ),
      recheck: z.boolean().optional().describe("Also assess attachments this build already assessed (skipped by default: same build, same result). Default: false."),
    },
  },
  async ({ library_id, library_type, item_keys, collection, include_subcollections, tag, all, dryRun, concurrency, recheck }) => {
    requireNonBlank(library_id, "library_id");
    if (!all && !(item_keys && item_keys.length) && !collection && !tag) throw new Error("Give item_keys, collection, tag or all: true.");
    if (!collection && include_subcollections !== undefined) throw new Error("'include_subcollections' needs 'collection'.");
    const lib = await resolveLibrary(library_type, library_id);
    const id = lib.id;
    const type = lib.type === "users" ? "user" : "group";
    let collectionKeys;
    if (collection) {
      const scope = await resolveCollection(collection, { includeSubcollections: include_subcollections !== false, library_type: type, library_id: id });
      collectionKeys = scope.keys;
    }
    const input = { library: { type, id }, itemKeys: item_keys, collection: collectionKeys, tag, all: Boolean(all) };
    return jsonResult(await jobs().start(input, { dryRun: dryRun !== false, concurrency, recheck: Boolean(recheck) }));
  }
);

defineTool(
  "assessment_job",
  {
    title: "Follow or control a text-layer assessment job",
    description:
      "action 'status' (default): progress, class distribution, time per PDF, peak memory, failures, PDFs without a " +
      "parent item (must not exist; skipped), edited notes; detail: true lists every unit. 'list': the jobs. " +
      "'resume': goes on with open and failed units (also after a restart of Claude Desktop, when a job shows " +
      "'interrupted'). 'cancel': running units finish, no new ones start. 'decide': for attachments assessed by " +
      "another build — decisions {<old commit>: 'keep'|'rerun'} or {all: …}, as the user chose; then the job goes on.",
    inputSchema: {
      action: z.enum(["status", "list", "resume", "cancel", "decide"]).optional().describe("Default: status."),
      job_id: z.string().optional().describe("The job (from assess_attachments or action 'list')."),
      decisions: z.record(z.enum(["keep", "rerun"])).optional().describe("For 'decide': {<old commit>: 'keep'|'rerun'} or {all: 'keep'|'rerun'}."),
      detail: z.boolean().optional().describe("For 'status': list every unit."),
    },
  },
  async ({ action = "status", job_id, decisions, detail }) => {
    const m = jobs();
    if (action === "list") return jsonResult({ jobs: m.list() });
    const id = requireNonBlank(job_id, "job_id");
    if (action === "resume") return jsonResult(m.resume(id));
    if (action === "cancel") return jsonResult(m.cancel(id));
    if (action === "decide") return jsonResult(m.decide(id, decisions));
    return jsonResult(m.status(id, { detail: Boolean(detail) }));
  }
);

// Only actually start serving over stdio when this file is run directly
// (e.g. `node index.js`), not when it's imported elsewhere — such as by the
// test suite, which imports these functions to test them in isolation.
const isMainModule = import.meta.url === pathToFileURL(process.argv[1]).href;

// The server's self-description: what MCP clients get from tools/list (name,
// version, every tool with its description and inputSchema), plus each JSON
// tool's outputSchema from outputSchemas (not part of tools/list). Asked
// through an in-memory MCP client; no network, no API key, no Zotero needed.
async function listToolsJson() {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "list-tools", version: "1" });
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    // the output schemas (documentation, not sent by tools/list), converted
    // the way the SDK converts input schemas
    const { toJsonSchemaCompat } = await import("@modelcontextprotocol/sdk/server/zod-json-schema-compat.js");
    for (const t of tools) {
      if (outputSchemas[t.name]) t.outputSchema = toJsonSchemaCompat(z.object(outputSchemas[t.name]), { strictUnions: true, pipeStrategy: "output" });
    }
    return { server: client.getServerVersion(), transport: "stdio", tools };
  } finally {
    await client.close();
  }
}

if (isMainModule && process.argv.includes("--list-tools")) {
  // `node index.js --list-tools`: print the schemas and exit (for another
  // client or AI to build its own interface); doesn't start serving.
  // exit only once the output is written: on a pipe, process.exit right
  // after write() would cut it off (stdout to a pipe is asynchronous)
  process.stdout.write(JSON.stringify(await listToolsJson(), null, 2) + "\n", () => process.exit(0));
} else if (isMainModule) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr only: stdout carries the MCP protocol. Never print the API key.
  console.error(
    `[zotero-annotations] ready (${sources.configured.local ? "local API " : "Web API "}${sources.configured.base}); waiting for requests on stdio`
  );
}

export {
  sources,
  outputSchemas,
  listToolsJson,
  checkOutput,
  buildApiError,
  buildNetworkError,
  isNetworkError,
  zoteroFetch,
  setRateLimitPause,
  trashOf,
  withoutTrash,
  trashNote,
  clearTrashCache,
  normalizeType,
  inferType,
  resolveLibrary,
  fetchCollections,
  collectionSubtree,
  normalizeCollectionPath,
  resolveCollection,
  fetchCollectionItems,
  collectionRef,
  searchInCollection,
  isBlank,
  requireNonBlank,
  validateLibraryParams,
  resolveSearchLimit,
  resolveSearchTag,
  server,
  singleFetch,
  zoteroFetchRaw,
  getAccessibleLibraries,
  fetchAcrossLibraries,
  searchAcrossLibraries,
  resolveFullText,
  formatFullTextResult,
  indexingStatusLine,
  creatorDisplayName, 
  extractCreatorsByType, 
  creatorsOfType, 
  creatorFields, 
  classifyIndexCompleteness,
  fetchIndexableAttachments,
  resolveTargetLibraries,
  auditOneLibrary,
  auditIndexCoverage,
  formatCoverageReport,
  coverageNotCheckedReminder,
  findItemsWithoutAttachmentsInLibrary,
  findItemsWithoutAttachments,
  filterUnindexed,
  filterPartiallyIndexed,
  auditLibraryCompleteness,
  formatCompletenessReport,
  itemJson,
  itemSummaryJson,
  itemAllJson,
  itemFieldsJson,
  normalizeFieldList,
  fetchAttachmentFile,
  assessmentAttachments,
  assessmentFile,
  loadDocument,
  resolveReadable,
  findBookOf,
  isbnSet,
  missingFieldNotes,
  lookupProperty,
  annotationJson,
  pdfLink,
  withPages,
  childJson,
  libraryRef,
  listByAddedJson,
  schemaFetch,
  getKeyOwner,
  parseTotalResults,
  fetchAllAnnotations,
  annotationFetchStatus,
  annotationPositionIndex,
  toolSchemas,
  parseDateBound,
  resolveAddedFilter,
  itemAddedMs,
  resolveAddedBy,
  addedByMatches,
  filterItemsByAdded,
  addedFilterWarnings,
  listItemsByAddedInLibrary,
  listItemsByAdded,
  anyLibraryHitLimit,
  describeAddedFilter,
};
