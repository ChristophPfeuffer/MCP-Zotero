// Where the MCP reads Zotero data from: the Zotero Web API or Zotero
// desktop's local API. The one place that knows the two base URLs, the API
// key header, and which source a read uses.
//
// Decision: the source is a value chosen per tool call (and per job), held
//   in an AsyncLocalStorage context that defineTool (index.js) sets around
//   every tool handler; the low-level helpers (singleFetch, trashOf,
//   fetchAttachmentFile, schemaFetch, getAccessibleLibraries) ask
//   `forKind(kind)` instead of reading a fixed constant.
// Why: the source decision sits in one place, and the ~35 helpers between a
//   tool and the request keep their signatures; with no context (tests,
//   direct calls) the configured mode applies.
// Alternatives: (a) a parameter passed through every helper — a large diff,
//   and a forgotten pass-through silently falls back to the default;
//   (b) module constants (as before) — one source per process, no per-call
//   choice (Uwe, 2026-12-06: option B).
//
// Decision: a read asks for its *data kind* (KINDS), not just "the source".
// Why: the hybrid mode (next step) decides per kind — e.g. the library list
//   and the key owner always come from the Web API, items from the local API
//   once it is verified to be in sync. For now every kind uses the
//   configured mode: no behaviour change.
// Alternatives: one source per call for everything — the hybrid mode would
//   have to special-case reads inside the helpers again.
//
// Writes don't go through here: zotero-write.js always writes through the
// Web API (WEB_BASE).
//
// No module state: index.js creates one context per import
// (createSources), so tests that import index.js afresh with another
// environment get their own.

import { AsyncLocalStorage } from "node:async_hooks";

const WEB_BASE = "https://api.zotero.org";
const LOCAL_BASE = "http://127.0.0.1:23119/api";
// The companion plugin's endpoints on the same local server (sync-check.js).
const PLUGIN_BASE = "http://127.0.0.1:23119/mcp-zotero";

// The data kinds a read can ask for.
//   items      item data, listings, children, trash, collections
//   fulltext   Zotero's full-text index (/fulltext)
//   file       an attachment's stored file (/file)
//   schema     item types, fields, creator types
//   libraries  the library list and the API key's owner
const KINDS = Object.freeze(["items", "fulltext", "file", "schema", "libraries"]);

const WEB = Object.freeze({ kind: "web", local: false, base: WEB_BASE });
const LOCAL = Object.freeze({ kind: "local", local: true, base: LOCAL_BASE });

// The configured mode from the environment: "local" when ZOTERO_LOCAL is
// "true", else "web".
function readMode(env = process.env) {
  return (env.ZOTERO_LOCAL || "false").toLowerCase() === "true" ? "local" : "web";
}

// True for a URL of Zotero desktop's local server (error hints differ).
function isLocalUrl(url) {
  return typeof url === "string" && url.startsWith("http://127.0.0.1:23119/");
}

// One source context: {mode, configured, current(), forKind(kind),
// run(source, fn), headers(source, extra)}.
//   current()       the source of the running tool call (or the configured
//                   one outside a call)
//   forKind(kind)   the source a read of this kind uses; for now the
//                   current source for every kind
//   run(src, fn)    runs fn (and everything it awaits or starts) with src
//   headers(src)    request headers: the API key only for the Web API
function createSources({ mode = "web", apiKey = "" } = {}) {
  const configured = mode === "local" ? LOCAL : WEB;
  const als = new AsyncLocalStorage();
  const current = () => als.getStore() || configured;
  const forKind = (kind) => {
    if (!KINDS.includes(kind)) throw new Error(`source.js: unknown data kind '${kind}'`);
    return current();
  };
  const run = (src, fn) => als.run(src, fn);
  const headers = (src, extra = {}) => ({ ...extra, ...(!src.local && apiKey ? { "Zotero-API-Key": apiKey } : {}) });
  return { mode, configured, current, forKind, run, headers };
}

export { createSources, readMode, isLocalUrl, KINDS, WEB, LOCAL, WEB_BASE, LOCAL_BASE, PLUGIN_BASE };
