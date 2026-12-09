// Write layer: the only place where the MCP changes a Zotero library.
//
// Purpose-bound on purpose — there is no general write tool. It writes two
// things only:
// - the 'text:' tags of an attachment (the result of the text-layer
//   assessment). The 'text:' tags are replaced as a set; every other tag of
//   the item stays exactly as it is.
// - the MCP's own assessment note under the attachment's parent item,
//   recognised by its marker line. Notes without the marker are never read
//   for changing, changed or deleted.
//
// Always through the Web API (the local API is read-only), also when the MCP
// reads through the local API. Off unless ZOTERO_WRITE=true. Writes are
// versioned (optimistic locking): an item that changed since it was read
// gives 412, and is read again and written again. 'Backoff', 'Retry-After',
// 429 and 503 are respected. At most 50 objects per request (Zotero Web API
// v3, write_requests).
//
// Pure apart from the injected fetch/sleep, so the tests run against a mocked
// API.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WEB_BASE } from "./source.js";

const WEB_API = WEB_BASE;
const BATCH = 50; // Zotero: "Up to 50 ... items can be created/updated in a single request"
const MAX_ATTEMPTS = 4; // per request, for 412/429/503 and network errors
const TEXT_PREFIX = "text:";

// The assessment values. 'no-file' and 'error' stand alone; the
// classes (and 'garbled', the whole-text finding) can be combined.
const TEXT_CLASSES = ["plausible", "ocr", "repaired", "image-only", "garbled"];
const TEXT_ALONE = ["no-file", "error"];
// Values the MCP doesn't write but still treats as its own, so a tag with
// them is replaced: 'text:assessing', written by early builds.
// Decision: no "in progress" tag — an attachment keeps its last complete
//   assessment until the new one is written (see jobs.js).
// Why: an aborted run must not leave attachments looking "in progress" or
//   unassessed; where a run stopped is in the job file.
// Alternatives: an 'assessing' tag set at the start — after an abort it stays
//   and hides the last real result.
const RETIRED = ["assessing"];

// Checks a set of 'text:' values and returns their tags ("text:ocr" …), in a
// fixed order so that the same result always gives the same tags.
function textTags(values) {
  const vs = [...new Set(values)];
  if (!vs.length) throw new Error("No 'text:' value given.");
  for (const v of vs) {
    if (!TEXT_CLASSES.includes(v) && !TEXT_ALONE.includes(v)) throw new Error(`Unknown 'text:' value '${v}'.`);
  }
  if (vs.some((v) => TEXT_ALONE.includes(v)) && vs.length > 1) {
    throw new Error(`'text:${vs.find((v) => TEXT_ALONE.includes(v))}' can't be combined with other 'text:' values.`);
  }
  return [...TEXT_CLASSES, ...TEXT_ALONE].filter((v) => vs.includes(v)).map((v) => TEXT_PREFIX + v);
}

// The item's tags with the MCP's own 'text:' tags (the values above) replaced
// by `tags`. Every other tag stays unchanged, with its type and in its order —
// also one that merely starts with 'text:' (e.g. "text: checked by hand").
const OWN_TAGS = new Set([...TEXT_CLASSES, ...TEXT_ALONE, ...RETIRED].map((v) => TEXT_PREFIX + v));
// The build that assessed the attachment: "MCP-build:<short git commit>" —
// the MCP's too, replaced with the 'text:' tags.
const BUILD_PREFIX = "MCP-build:";
const BUILD_TAG = /^MCP-build:[0-9a-f]{7,40}$/;
// One of the MCP's own tags ('text:' values above, MCP-build:<commit>)?
const isOwnTag = (tag) => OWN_TAGS.has(tag) || BUILD_TAG.test(tag);
// The MCP-build tag for a git commit (checked to be a commit hash).
const buildTag = (commit) => {
  if (!/^[0-9a-f]{7,40}$/.test(String(commit))) throw new Error(`Invalid build '${commit}' — a git commit hash is expected.`);
  return BUILD_PREFIX + commit;
};
// The item's tags without the MCP's own, plus the new ones (as plain tags).
function mergeTextTags(existing, tags) {
  const kept = (existing || []).filter((t) => !isOwnTag(String(t.tag)));
  return [...kept, ...tags.map((tag) => ({ tag }))];
}

// Same set of tags? Order doesn't count: Zotero returns tags sorted, not in
// the order they were written — comparing in order would write an unchanged
// result again.
// A tag's identity for the comparison: its name and type.
const tagKey = (t) => `${t.tag}\u0000${t.type || 0}`;
const sameTags = (a, b) => JSON.stringify((a || []).map(tagKey).sort()) === JSON.stringify((b || []).map(tagKey).sort());

// --- notes -------------------------------------------------------------------
//
// The MCP's note is one paragraph per line (title first) and the marker line
// last. The marker names the attachment, the file's MD5, the analysis (its
// result hash, see analysis-fingerprint.js), the git commit of the build and
// the date of the check, and carries a short hash of every line the MCP wrote
// (the date is in the marker only, so it is not part of the hashes). Zotero's
// note editor wraps the HTML in <div data-schema-version="…"> and may add
// empty paragraphs; both are ignored.
//
// Someone edited the note (a line hash or the marker line doesn't match):
// - the text the MCP would write now has exactly the line hashes of the
//   marker → it is the original: compared line by line with the note
//   (added / changed / deleted, with line numbers and text) and reported.
//   The MCP's content wins — a person may comment, not delete: deleted
//   lines of the MCP are put back where they were, a changed
//   line gets its original back with the person's version kept right below
//   it, lines a person added stay as they are (with their formatting). The
//   title gets " [modified]" (once); the note stays the MCP's (marker kept),
//   so later runs compare it again;
// - otherwise (other file, other result) the original can't be rebuilt →
//   reported as edited by hand, the note gets " [modified]" and is released
//   (marker word "…-edited": the MCP never touches it again), and a new note
//   with the standard title is created.
// " [modified]" at the end of a line is not part of its hash, so marking a
// note is not an edit of its own.
// Every new analysis result hash must be documented exactly
// (docs/analysis-versions.md): what it changes in the result and in the note.

const MARKER = "zotero-mcp:text-assessment";
const EDITED_MARKER = `${MARKER}-edited`;
const MODIFIED = " [modified]";

// Line helpers: whitespace squashed; a line without " [modified]"; the
// short hash of a line as the marker carries it (8 hex digits of SHA-1 over
// the squashed, unmarked, NFC-normalized text).
const squash = (s) => String(s).replace(/\s+/g, " ").trim();
const unmarked = (text) => (text.endsWith(MODIFIED.trim()) ? squash(text.slice(0, -MODIFIED.trim().length)) : text);
const lineHash = (text) => createHash("sha1").update(unmarked(squash(text)).normalize("NFC")).digest("hex").slice(0, 8);

// The marker line of the MCP's note (see "notes" above).
function markerLine({ attachmentKey, md5, analysis, commit, checked }, hashes = []) {
  const build = commit ? ` commit=${commit}` : "";
  const date = checked ? ` checked=${checked}` : "";
  const lines = hashes.length ? ` lines=${hashes.join(",")}` : "";
  return `${MARKER} attachment=${attachmentKey} md5=${md5 || "-"} analysis=${analysis}${build}${date}${lines}`;
}

// The marker of a note's HTML, or null if the note isn't the MCP's (any
// more — a released note has the "-edited" marker). 'analysis': the result hash of the analysis (analysis
// fingerprint); 'commit': the git commit of the build that wrote it; 'checked': the
// date of the check; 'lines': the hashes of the lines the MCP wrote — each
// null when absent.
const MARKER_RE = /zotero-mcp:text-assessment attachment=([A-Z0-9]{8}) md5=([0-9a-f]{32}|-) analysis=([0-9a-f]{8}|\d+)(?: commit=([0-9a-f]{7,40}))?(?: checked=(\d{4}-\d{2}-\d{2}))?(?: lines=((?:[0-9a-f]{8},)*[0-9a-f]{8}))?/;
// See the comment above MARKER_RE.
function parseMarker(html) {
  const m = String(html || "").match(MARKER_RE);
  if (!m) return null;
  return { attachmentKey: m[1], md5: m[2] === "-" ? null : m[2], analysis: m[3], commit: m[4] || null, checked: m[5] || null, lines: m[6] ? m[6].split(",") : null };
}

// Identity of the MCP build: a short hash over its program files and
// package-lock.json (which pins every dependency, pdf.js and the canvas
// included), so one value covers the MCP and everything it runs on. Line
// endings are normalised: the same build gives the same hash on Windows and
// macOS. Files that are missing are skipped (their names are hashed with the
// content, so a missing file still changes the result).
const CODE_FILES = ["index.js", "source.js", "sync-check.js", "document.js", "pdf-engine.js", "zotero-write.js", "analysis-fingerprint.js", "assess.js", "assess-worker.js", "jobs.js", "build-info.js", "package.json", "package-lock.json"];
// See the comment above CODE_FILES.
function codeHash(dir = dirname(fileURLToPath(import.meta.url)), files = CODE_FILES) {
  const h = createHash("sha1");
  for (const f of files) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    h.update(`${f}\0${readFileSync(p, "utf8").replace(/\r\n/g, "\n")}\0`);
  }
  return h.digest("hex").slice(0, 8);
}

// Is the note's original the text the MCP would write now? Checked, not
// assumed: the hashes of the rebuilt lines must be exactly the hashes the
// marker recorded when the note was written. Then a line-by-line comparison
// is exact; otherwise the result for this file has changed (other file,
// other analysis) and the original can't be rebuilt.
const rebuildable = (old, content) => Boolean(old.lines) && JSON.stringify([content.title, ...content.lines].map(lineHash)) === JSON.stringify(old.lines);

// HTML escaping and decoding of note text (the entities Zotero's editor writes).
const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeHtml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
    return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  });
}

// The text lines of a note: one per paragraph, heading or list item, in
// order, without empty ones — numbered from 1 as they appear in Zotero.
const BLOCK = /<(p|h[1-6]|li|pre|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi;
// (see BLOCK above)
function noteLines(html) {
  const out = [];
  for (const m of String(html || "").matchAll(BLOCK)) {
    const text = squash(decodeHtml(m[2].replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")));
    if (text) out.push(text);
  }
  return out;
}

// Note HTML: the title as a heading, the body lines, and the marker line last.
function noteHtml(marker, { title, lines }) {
  const hashes = [title, ...lines].map(lineHash);
  return [
    `<h2>${escapeHtml(title)}</h2>`,
    ...lines.map((l) => `<p>${escapeHtml(l)}</p>`),
    `<p>${escapeHtml(markerLine(marker, hashes))}</p>`,
  ].join("\n");
}

// Is this note line the MCP's marker line?
const isMarkerLine = (text) => text.includes(MARKER);

// Whether the MCP's note was edited, from the hashes in its marker. null: not
// the MCP's note. {known: false, edited: true}: no hashes (can't be told,
// treated as edited). Else {known: true, edited, added: [{line, text}] — lines
// the MCP didn't write, changed ones included —, removed: how many of the
// MCP's lines are gone or changed, markerChanged: {line, text} when the
// marker line itself was edited (e.g. text appended to it), else null}.
function noteEdits(html) {
  const marker = parseMarker(html);
  if (!marker) return null;
  if (!marker.lines) return { known: false, edited: true, added: [], removed: 0, markerChanged: null };
  const expected = [...marker.lines];
  const exactMarker = markerLine(marker, marker.lines);
  const added = [];
  let markerChanged = null;
  let markerSeen = false;
  noteLines(html).forEach((text, i) => {
    if (!markerSeen && isMarkerLine(text)) {
      markerSeen = true;
      if (text !== exactMarker) markerChanged = { line: i + 1, text };
      return;
    }
    const k = expected.indexOf(lineHash(text));
    if (k >= 0) expected.splice(k, 1);
    else added.push({ line: i + 1, text });
  });
  return { known: true, edited: added.length > 0 || expected.length > 0 || markerChanged !== null, added, removed: expected.length, markerChanged };
}

// Line-by-line comparison of the MCP's original note with the note as it is
// now (longest common subsequence). Between two matching lines, a deleted and
// an added line that share most of their words are reported as one changed
// line. Line numbers: of the note as it is now (deleted lines: of the
// original). Returns [{type: 'added' | 'changed' | 'deleted', line, text,
// from?}] in the order of the note.
const words = (s) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
// How many words two lines share, relative to the longer one (0–1).
function similarity(x, y) {
  const a = words(x);
  const b = words(y);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const w of a) if (b.has(w)) common++;
  return common / Math.max(a.size, b.size);
}
const CHANGED_SIMILARITY = 0.5;

// See "Line-by-line comparison" above.
function noteDiff(originalHtml, currentHtml) {
  const a = noteLines(originalHtml).map(unmarked);
  const b = noteLines(currentHtml).map(unmarked);
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out = [];
  let hunk = { deleted: [], added: [] };
  const flush = () => {
    const pairs = new Map(); // added index → deleted index
    const used = new Set();
    hunk.added.forEach((ad, k) => {
      let best = -1;
      let bestSim = CHANGED_SIMILARITY;
      hunk.deleted.forEach((de, d) => {
        const s = similarity(de.text, ad.text);
        if (!used.has(d) && s >= bestSim) {
          best = d;
          bestSim = s;
        }
      });
      if (best >= 0) {
        used.add(best);
        pairs.set(k, best);
      }
    });
    const ops = [
      ...hunk.added.map((ad, k) => (pairs.has(k) ? { type: "changed", line: ad.line, from: hunk.deleted[pairs.get(k)].text, text: ad.text } : { type: "added", line: ad.line, text: ad.text })),
      ...hunk.deleted.filter((_, d) => !used.has(d)).map((de) => ({ type: "deleted", line: de.line, text: de.text })),
    ];
    ops.sort((x, y) => x.line - y.line || (x.type === "deleted" ? -1 : 1));
    out.push(...ops);
    hunk = { deleted: [], added: [] };
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      hunk.added.push({ line: j + 1, text: b[j] });
      j++;
    } else {
      hunk.deleted.push({ line: i + 1, text: a[i] });
      i++;
    }
  }
  flush();
  return out;
}

// The note's blocks (paragraphs, headings, list items) with their HTML and
// text, without empty ones.
function noteBlocks(html) {
  const out = [];
  for (const m of String(html || "").matchAll(BLOCK)) {
    const text = squash(decodeHtml(m[2].replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")));
    if (text) out.push({ html: m[0], text, key: unmarked(text) });
  }
  return out;
}

// The note with the MCP's content restored (see the header): the original's
// blocks in their order, the person's additions where they were, a changed
// MCP line as original + the person's version below it. A changed marker
// line gets the original marker back; what the person appended to it stays
// as a paragraph of its own.
function restoreNote(originalHtml, currentHtml) {
  const a = noteBlocks(originalHtml);
  const b = noteBlocks(currentHtml);
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i].key === b[j].key ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out = [];
  let hunk = { deleted: [], added: [] };
  const comment = (orig, mine) => {
    if (!isMarkerLine(orig.text)) return mine.html;
    const rest = squash(mine.text.replace(orig.text, ""));
    return rest ? `<p>${escapeHtml(rest)}</p>` : null;
  };
  const flush = () => {
    const pairOf = new Map(); // deleted index → added index
    const used = new Set();
    hunk.deleted.forEach((de, d) => {
      let best = -1;
      let bestSim = CHANGED_SIMILARITY;
      hunk.added.forEach((ad, k) => {
        const sim = isMarkerLine(de.text) && isMarkerLine(ad.text) ? 1 : similarity(de.text, ad.text);
        if (!used.has(k) && sim >= bestSim) {
          best = k;
          bestSim = sim;
        }
      });
      if (best >= 0) {
        used.add(best);
        pairOf.set(d, best);
      }
    });
    hunk.deleted.forEach((de, d) => {
      out.push(de.html);
      if (pairOf.has(d)) {
        const c = comment(de, hunk.added[pairOf.get(d)]);
        if (c) out.push(c);
      }
    });
    hunk.added.forEach((ad, k) => {
      if (!used.has(k)) out.push(ad.html);
    });
    hunk = { deleted: [], added: [] };
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i].key === b[j].key) {
      flush();
      out.push(b[j].html);
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      hunk.added.push(b[j]);
      j++;
    } else {
      hunk.deleted.push(a[i]);
      i++;
    }
  }
  flush();
  return out.join("\n");
}

// The same content as the note's, ignoring Zotero's wrapping and the date of
// the check in the marker?
const withoutDate = (lines) => lines.map((l) => (isMarkerLine(l) ? l.replace(/ checked=\d{4}-\d{2}-\d{2}/, "") : l));
const sameContent = (html, newHtml) => JSON.stringify(withoutDate(noteLines(html))) === JSON.stringify(withoutDate(noteLines(newHtml)));

// " [modified]" at the end of the note's title (its first heading), once.
// Without a heading a "[modified]" paragraph is put first.
function modifiedHtml(html) {
  const s = String(html);
  const h = s.match(/(<h[1-6]\b[^>]*>)([\s\S]*?)(<\/h[1-6]>)/i);
  if (!h) return s.replace(/^(\s*<div\b[^>]*>)?/i, (m) => `${m}<p>${MODIFIED.trim()}</p>`);
  if (squash(decodeHtml(h[2].replace(/<[^>]+>/g, ""))).endsWith(MODIFIED.trim())) return s;
  return s.replace(h[0], `${h[1]}${h[2]}${MODIFIED}${h[3]}`);
}
// Does the note's title already end with " [modified]"?
const isModified = (html) => modifiedHtml(html) === String(html);

// The edited note handed back to its author: " [modified]" after the title
// and the marker word changed, so the MCP never treats it as its own again.
// Everything else stays as the person left it.
function releasedHtml(html) {
  return modifiedHtml(html).split(`${MARKER} attachment=`).join(`${EDITED_MARKER} attachment=`);
}

// --- HTTP -------------------------------------------------------------------

// The URL prefix of a library ({type: "group"|"user", id}) — /groups/<id> or /users/<id>.
const prefix = (library) => {
  if (!library || !["group", "user"].includes(library.type) || !/^\d+$/.test(String(library.id))) {
    throw new Error(`Invalid library ${JSON.stringify(library)}.`);
  }
  return `/${library.type}s/${library.id}`;
};

// Seconds from a 'Backoff' or 'Retry-After' header (null if absent/unparsable).
function headerSeconds(headers, name) {
  const v = headers && headers.get ? headers.get(name) : null;
  const n = v === null || v === undefined ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// The writer: {checkWriteAccess, setTextTags, upsertNote, removeNote,
// inspectNote}. apiKey: a Web API key with write access; enabled: the
// ZOTERO_WRITE switch; commit: the build's git commit (MCP-build tag, note
// marker). baseUrl, fetch, sleep and today are replaceable for tests.
function createWriter({
  apiKey,
  enabled = (process.env.ZOTERO_WRITE || "false").toLowerCase() === "true",
  baseUrl = WEB_API,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  today = () => new Date().toLocaleDateString("sv-SE"), // local date, YYYY-MM-DD
  commit = null, // the git commit of the running build (MCP-build tag, marker)
} = {}) {
  let backoffUntil = 0;
  const checked = new Map(); // library prefix → true once write access is confirmed

  function guard() {
    if (!enabled) throw new Error("Zotero writes are off: set ZOTERO_WRITE=true in the server's env to allow 'text:' tags and assessment notes.");
    if (!apiKey) throw new Error("Zotero writes need ZOTERO_API_KEY (a Web API key with write access).");
  }

  // One request with Backoff/Retry-After/429/503 handling. Returns the
  // response for every other status (the caller handles 412 and errors).
  async function request(method, path, { body, headers = {} } = {}) {
    const url = `${baseUrl}${path}`;
    for (let attempt = 1; ; attempt++) {
      const wait = backoffUntil - Date.now();
      if (wait > 0) await sleep(wait);
      let res;
      try {
        res = await fetch(url, {
          method,
          headers: {
            "Zotero-API-Key": apiKey,
            "Zotero-API-Version": "3",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...headers,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        if (attempt >= MAX_ATTEMPTS) throw new Error(`Zotero write ${method} ${path} failed: ${e.message}`);
        await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      const backoff = headerSeconds(res.headers, "Backoff");
      if (backoff !== null) backoffUntil = Math.max(backoffUntil, Date.now() + backoff * 1000);
      if (res.status === 429 || res.status === 503) {
        if (attempt >= MAX_ATTEMPTS) throw new Error(`Zotero write ${method} ${path}: HTTP ${res.status} after ${attempt} attempts — try again later.`);
        const retry = headerSeconds(res.headers, "Retry-After");
        await sleep(retry !== null ? retry * 1000 : 1000 * 2 ** (attempt - 1));
        continue;
      }
      return res;
    }
  }

  async function fail(res, what) {
    const text = await res.text().catch(() => "");
    const hint =
      res.status === 403
        ? " — the API key has no write access to this library (zotero.org/settings/keys)"
        : res.status === 413
          ? " — too many objects in one request"
          : "";
    return new Error(`Zotero write failed (${what}): HTTP ${res.status}${hint}${text ? `: ${text.slice(0, 200)}` : ""}`);
  }

  // Confirms write access before the first write to a library (reads
  // /keys/current, writes nothing). Throws with a clear message otherwise.
  async function checkWriteAccess(library) {
    guard();
    const p = prefix(library);
    if (checked.get(p)) return true;
    const res = await request("GET", "/keys/current");
    if (!res.ok) throw await fail(res, "reading the API key's permissions");
    const k = await res.json();
    const access = (k && k.access) || {};
    const ok =
      library.type === "group"
        ? Boolean((access.groups && ((access.groups[library.id] && access.groups[library.id].write) || (!access.groups[library.id] && access.groups.all && access.groups.all.write))))
        : Boolean(access.user && access.user.write && String(k.userID) === String(library.id));
    if (!ok) throw new Error(`The Zotero API key has no write access to ${p.slice(1)} — 'text:' tags and notes can't be written. Allow writing for this library at zotero.org/settings/keys.`);
    checked.set(p, true);
    return true;
  }

  // Current JSON of up to 50 items (key → {key, version, data}).
  async function readItems(library, keys) {
    const res = await request("GET", `${prefix(library)}/items?itemKey=${keys.map(encodeURIComponent).join(",")}&format=json&limit=${BATCH}`);
    if (!res.ok) throw await fail(res, "reading items");
    const items = await res.json();
    return new Map(items.map((i) => [i.key, i]));
  }

  // Sets the 'text:' tags of attachments: [{key, values: ["plausible","ocr"]}];
  // values [] removes the MCP's 'text:' tags (back to "not assessed").
  // Read, merge, write in batches of 50; objects that changed in between
  // (412) are read and written again. Returns {written, unchanged, failed}
  // with item keys; failed: [{key, code, message}].
  async function setTextTags(library, updates) {
    await checkWriteAccess(library);
    const wanted = new Map(updates.map((u) => [u.key, u.values.length ? [...textTags(u.values), ...(u.build || commit ? [buildTag(u.build || commit)] : [])] : []]));
    const out = { written: [], unchanged: [], failed: [] };
    const keys = [...wanted.keys()];
    for (let i = 0; i < keys.length; i += BATCH) {
      let pending = keys.slice(i, i + BATCH);
      for (let attempt = 1; pending.length && attempt <= MAX_ATTEMPTS; attempt++) {
        const items = await readItems(library, pending);
        const body = [];
        for (const key of pending) {
          const it = items.get(key);
          if (!it) {
            out.failed.push({ key, code: 404, message: "item not found" });
            continue;
          }
          const tags = mergeTextTags(it.data.tags, wanted.get(key));
          if (sameTags(tags, it.data.tags || [])) out.unchanged.push(key);
          else body.push({ key, version: it.version, tags });
        }
        if (!body.length) {
          pending = [];
          break;
        }
        const res = await request("POST", `${prefix(library)}/items`, { body });
        // The docs don't say whether a version conflict of one object fails
        // the whole request (412) or only that object (failed[i].code 412):
        // both are handled by reading and writing again.
        if (res.status === 412 && attempt < MAX_ATTEMPTS) {
          pending = body.map((b) => b.key);
          continue;
        }
        if (!res.ok) throw await fail(res, "writing 'text:' tags");
        const r = await res.json();
        for (const k of Object.values(r.successful || r.success || {})) out.written.push(typeof k === "string" ? k : k.key);
        for (const k of Object.values(r.unchanged || {})) out.unchanged.push(k);
        const retry = [];
        for (const [idx, f] of Object.entries(r.failed || {})) {
          const key = f.key || body[idx].key;
          if (f.code === 412 && attempt < MAX_ATTEMPTS) retry.push(key);
          else out.failed.push({ key, code: f.code, message: f.message });
        }
        pending = retry;
      }
    }
    return out;
  }

  // The MCP's note for an attachment among the parent's child notes, or null.
  async function findNote(library, parentKey, attachmentKey) {
    const res = await request("GET", `${prefix(library)}/items/${encodeURIComponent(parentKey)}/children?itemType=note&format=json&limit=100`);
    if (!res.ok) throw await fail(res, "reading child notes");
    const notes = await res.json();
    const own = notes.filter((n) => {
      const m = parseMarker(n.data && n.data.note);
      return m && m.attachmentKey === attachmentKey;
    });
    return own[0] || null;
  }

  async function createNote(library, parentKey, attachmentKey, html) {
    const res = await request("POST", `${prefix(library)}/items`, {
      body: [{ itemType: "note", parentItem: parentKey, note: html, tags: [] }],
      headers: { "Zotero-Write-Token": randomBytes(16).toString("hex") },
    });
    if (!res.ok) throw await fail(res, "creating the assessment note");
    const r = await res.json();
    const ok = Object.values(r.successful || r.success || {})[0];
    if (!ok) {
      const f = Object.values(r.failed || {})[0] || {};
      throw new Error(`Zotero refused the assessment note for ${attachmentKey}: ${f.code || "?"} ${f.message || ""}`.trim());
    }
    return typeof ok === "string" ? ok : ok.key;
  }

  // PATCH a note's HTML with its version; false on 412 (changed in between).
  async function patchNote(library, note, html, what) {
    const res = await request("PATCH", `${prefix(library)}/items/${note.key}`, {
      body: { note: html },
      headers: { "If-Unmodified-Since-Version": String(note.version) },
    });
    if (res.status === 412) return false;
    if (!res.ok) throw await fail(res, what);
    return true;
  }

  // Creates or replaces the MCP's note for an attachment under its parent.
  // marker: {attachmentKey, md5, analysis, commit?, checked?} (checked defaults
  // to today); content: {title, lines}. Returns {action, key, ...}:
  //   created / replaced / unchanged — the MCP's note, not edited by anyone;
  //   kept-edited — edited, original rebuildable (same result): the MCP's
  //     lines restored, the person's additions kept, " [modified]" after the
  //     title; `diff` against the original (see noteDiff), `restored` when
  //     the note was written;
  //   released-edited — edited, original not rebuildable (other file or
  //     result): " [modified]" and released (key `released`, `edits` from
  //     the hashes), and a new note created (key).
  async function upsertNote(library, parentKey, marker, content) {
    await checkWriteAccess(library);
    if (!parentKey) throw new Error(`Attachment ${marker.attachmentKey} has no parent item — no note is written for it.`);
    const m = { ...marker, commit: marker.commit || commit, checked: marker.checked || today() };
    const html = noteHtml(m, content);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const existing = await findNote(library, parentKey, m.attachmentKey);
      if (!existing) return { action: "created", key: await createNote(library, parentKey, m.attachmentKey, html) };
      const edits = noteEdits(existing.data.note);
      if (!edits.edited) {
        if (sameContent(existing.data.note, html)) return { action: "unchanged", key: existing.key };
        if (!(await patchNote(library, existing, html, "replacing the assessment note"))) continue;
        return { action: "replaced", key: existing.key };
      }
      const old = parseMarker(existing.data.note);
      if (rebuildable(old, content)) {
        // the new text is the original (checked by its line hashes): rebuilt with the old marker
        const original = noteHtml({ ...m, commit: old.commit, analysis: old.analysis, checked: old.checked }, content);
        const diff = noteDiff(original, existing.data.note);
        // restored against the original (old marker), then the marker brought
        // to this run (commit, analysis) — else the note would name another
        // build than the tags written next (noteMismatch)
        const oldMarker = escapeHtml(markerLine({ ...m, commit: old.commit, analysis: old.analysis, checked: old.checked }, old.lines));
        const restored = modifiedHtml(restoreNote(original, existing.data.note)).split(oldMarker).join(escapeHtml(markerLine(m, old.lines)));
        const write = !(sameContent(restored, existing.data.note) && isModified(existing.data.note));
        if (write && !(await patchNote(library, existing, restored, "restoring the edited assessment note"))) continue;
        return { action: "kept-edited", key: existing.key, diff, ...(write ? { restored: true } : {}) };
      }
      if (!(await patchNote(library, existing, releasedHtml(existing.data.note), "renaming the edited assessment note"))) continue;
      const key = await createNote(library, parentKey, m.attachmentKey, html);
      return { action: "released-edited", key, released: existing.key, edits };
    }
    throw new Error(`The assessment note for ${marker.attachmentKey} kept changing while it was written (412) — try again.`);
  }

  // Removes the MCP's note for an attachment (when the file has no finding
  // any more). A note someone edited is not deleted but gets " [modified]"
  // and is released to its author, unless force is set (only on an explicit
  // request). Returns {action: 'deleted' | 'none' | 'released-edited', key?,
  // edits?}.
  async function removeNote(library, parentKey, attachmentKey, { force = false } = {}) {
    await checkWriteAccess(library);
    if (!parentKey) return { action: "none" };
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const existing = await findNote(library, parentKey, attachmentKey);
      if (!existing) return { action: "none" };
      const edits = noteEdits(existing.data.note);
      if (edits.edited && !force) {
        if (!(await patchNote(library, existing, releasedHtml(existing.data.note), "renaming the edited assessment note"))) continue;
        return { action: "released-edited", key: existing.key, edits };
      }
      const res = await request("DELETE", `${prefix(library)}/items/${existing.key}`, {
        headers: { "If-Unmodified-Since-Version": String(existing.version) },
      });
      if (res.status === 412) continue;
      if (!res.ok && res.status !== 404) throw await fail(res, "deleting the assessment note");
      return { action: "deleted", key: existing.key };
    }
    throw new Error(`The assessment note for ${attachmentKey} kept changing while it was deleted (412) — try again.`);
  }

  // Read only: the MCP's note for an attachment and what was edited in it.
  // With the current result ({marker, content}) and the same file and
  // a rebuildable original, also the line-by-line diff against the original.
  // Reads only, so it works without ZOTERO_WRITE (dry runs) — a key is needed.
  async function inspectNote(library, parentKey, attachmentKey, current = null) {
    if (!apiKey) throw new Error("Reading notes needs ZOTERO_API_KEY.");
    const existing = parentKey ? await findNote(library, parentKey, attachmentKey) : null;
    if (!existing) return null;
    const old = parseMarker(existing.data.note);
    const out = { key: existing.key, marker: old, edits: noteEdits(existing.data.note) };
    if (current && rebuildable(old, current.content)) {
      out.diff = noteDiff(noteHtml({ ...old, ...current.marker, commit: old.commit, analysis: old.analysis, checked: old.checked }, current.content), existing.data.note);
    }
    return out;
  }

  return { checkWriteAccess, setTextTags, upsertNote, removeNote, inspectNote };
}

export { createWriter, textTags, mergeTextTags, markerLine, parseMarker, noteHtml, noteLines, noteEdits, noteDiff, restoreNote, releasedHtml, modifiedHtml, codeHash, CODE_FILES, TEXT_CLASSES, TEXT_ALONE, BATCH };
