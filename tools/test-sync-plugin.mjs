// Round-trip test of the Zotero plugin (zotero-plugin/) against real sync:
// changes made through the Web API must reach the local Zotero (plugin
// libraryVersion and local API content), and a change made locally must be
// listed by the plugin as unsynced until Zotero's auto-sync uploads it.
//
//   node tools/test-sync-plugin.mjs [attachmentKey]    (default 7DUXQN5N)
//
// WRITES to DarTwin (groups/6606399): one test collection, one test note,
// one test highlight annotation on the PDF attachment given — all deleted
// at the end, also after an error. Needs: Zotero running with the plugin
// installed and sync on; ZOTERO_API_KEY (Claude Desktop config, entry
// "zotero") with write access to DarTwin. The local write asks once in
// Zotero ("MCP-Zotero sync test …"): click "Allow" (not "Always Allow").
//
// Results on the Mac mini, 2026-12-05: Web → local 4.4–6.0 s, local →
// Web 3.6–3.9 s (docs/design-local-web-sync.md).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ATT = process.argv[2] || "7DUXQN5N";
const configPath =
  process.platform === "win32"
    ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : join(homedir(), ".config", "Claude", "claude_desktop_config.json");
const WKEY = JSON.parse(readFileSync(configPath, "utf8")).mcpServers.zotero.env.ZOTERO_API_KEY;
const L = "http://127.0.0.1:23119";
const LG = `${L}/api/groups/6606399`;
const W = "https://api.zotero.org/groups/6606399";
const H = { "Zotero-API-Key": WKEY, "Zotero-API-Version": "3", "Content-Type": "application/json" };
const TIMEOUT_S = 120;

const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6) + "s", ...a);
const results = [];
const record = (step, ok, seconds) => results.push({ step, ok, seconds });

const state = async () => (await fetch(`${L}/mcp-zotero/sync-state?library=groups/6606399`)).json();
const lget = async (p) => {
  const r = await fetch(LG + p);
  return r.status === 200 ? r.json() : { status: r.status };
};
const wget = async (p) => {
  const r = await fetch(W + p, { headers: H });
  return r.status === 200 ? r.json() : { status: r.status };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Polls until pred(state) holds; records the step with its time.
async function wait(step, pred) {
  const start = Date.now();
  let st;
  while (Date.now() - start < TIMEOUT_S * 1000) {
    st = await state();
    if (await pred(st)) {
      const s = (Date.now() - start) / 1000;
      log(`${step}: yes after ${s.toFixed(1)} s (plugin ${st.libraryVersion})`);
      record(step, true, s);
      return true;
    }
    await sleep(250);
  }
  log(`${step}: NOT within ${TIMEOUT_S} s (plugin ${st && st.libraryVersion})`);
  record(step, false, null);
  return false;
}

async function wpost(path, objects) {
  const r = await fetch(W + path, { method: "POST", headers: { ...H, "Zotero-Write-Token": crypto.randomUUID().replace(/-/g, "") }, body: JSON.stringify(objects) });
  const j = await r.json();
  if (!r.ok || Object.keys(j.failed || {}).length) throw new Error(`Web POST ${path}: HTTP ${r.status} ${JSON.stringify(j.failed || j)}`);
  return { key: j.successful["0"].key, version: Number(r.headers.get("Last-Modified-Version")) };
}

async function wpatch(key, body) {
  const v = (await wget(`/items/${key}`)).version;
  const r = await fetch(`${W}/items/${key}`, { method: "PATCH", headers: { ...H, "If-Unmodified-Since-Version": String(v) }, body: JSON.stringify(body) });
  if (r.status !== 204) throw new Error(`Web PATCH ${key}: HTTP ${r.status} ${await r.text()}`);
  return Number(r.headers.get("Last-Modified-Version"));
}

const made = {};
const settled = (v, more) => async (s) => s.libraryVersion >= v && !s.syncInProgress && (await more());

async function main() {
  const first = await fetch(`${L}/mcp-zotero/sync-state?library=groups/6606399`).catch((e) => ({ status: 0, text: async () => e.message }));
  if (first.status !== 200) throw new Error(`plugin: HTTP ${first.status} ${await first.text()} — plugin installed, Zotero running?`);
  log(`baseline: plugin ${(await first.json()).libraryVersion}`);

  // Web → local
  let r = await wpost("/collections", [{ name: "MCP sync test - will be deleted" }]);
  made.C = r.key;
  r = await wpost("/items", [{ itemType: "note", note: "<p>MCP-Zotero sync test - will be deleted</p>", tags: [{ tag: "mcp-sync-test-a" }], collections: [made.C] }]);
  made.N = r.key;
  log(`web: collection ${made.C}, note ${made.N} in it, v ${r.version}`);
  await wait("web→local: new collection, note with tag and membership", settled(r.version, async () => {
    const n = await lget(`/items/${made.N}`);
    return (await lget(`/collections/${made.C}`)).key === made.C && (n.data?.collections || []).includes(made.C) && n.data?.tags?.some((t) => t.tag === "mcp-sync-test-a");
  }));

  r = await wpost("/items", [{ itemType: "annotation", parentItem: ATT, annotationType: "highlight", annotationText: "MCP sync test", annotationComment: "created on the Web", annotationColor: "#ffd400", annotationPageLabel: "1", annotationSortIndex: "00000|000000|00000", annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[100, 100, 200, 120]] }) }]);
  made.A = r.key;
  log(`web: annotation ${made.A} on ${ATT}, v ${r.version}`);
  await wait("web→local: new annotation", settled(r.version, async () => (await lget(`/items/${made.A}`)).data?.annotationComment === "created on the Web"));

  await wpatch(made.N, { collections: [], tags: [{ tag: "mcp-sync-test-b" }] });
  const v = await wpatch(made.A, { annotationComment: "changed on the Web" });
  log(`web: membership removed, tag and comment changed, v ${v}`);
  await wait("web→local: tag, membership and annotation changes", settled(v, async () => {
    const n = await lget(`/items/${made.N}`);
    return (n.data?.collections || []).length === 0 && n.data?.tags?.some((t) => t.tag === "mcp-sync-test-b") && (await lget(`/items/${made.A}`)).data?.annotationComment === "changed on the Web";
  }));

  // Local → Web: one local write (one "Allow" in Zotero)
  const ln = await lget(`/items/${made.N}`);
  const la = await lget(`/items/${made.A}`);
  const sid = (await fetch(`${LG}/items?limit=1&format=keys`)).headers.get("Zotero-Server-ID");
  log('authorize: click "Allow" in Zotero');
  // Zotero answers only after the click; Node's fetch gives up after 300 s.
  const ar = await fetch(`${L}/api/local/authorize`, { method: "POST", headers: { "Content-Type": "application/json", "Zotero-Server-ID": sid }, body: JSON.stringify({ appName: "MCP-Zotero sync test: tag, collection, annotation" }) }).catch((e) => {
    throw new Error(`authorize: no answer from Zotero (${e.message}) — dialog not clicked within 5 min?`);
  });
  const lkey = (await ar.json().catch(() => ({}))).key;
  if (!lkey) throw new Error(`authorize: HTTP ${ar.status} (not allowed?)`);
  const lw = await fetch(`${LG}/items`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Zotero-API-Key": lkey, "Zotero-Server-ID": sid },
    body: JSON.stringify([
      { key: made.N, version: ln.version, collections: [made.C], tags: [{ tag: "mcp-sync-test-c" }] },
      { key: made.A, version: la.version, annotationComment: "changed locally" },
    ]),
  });
  const lj = await lw.json();
  if (!lw.ok || Object.keys(lj.failed || {}).length) throw new Error(`local write: HTTP ${lw.status} ${JSON.stringify(lj.failed || lj)}`);
  const st = await state();
  const listed = [made.N, made.A].every((k) => st.unsynced.item.includes(k));
  log(`local write done; plugin lists both as unsynced: ${listed}`);
  record("local: change listed as unsynced at once", listed, 0);
  await wait("local→web: uploaded by auto-sync", async (s) => ![made.N, made.A].some((k) => s.unsynced.item.includes(k)) && !s.syncInProgress);
  const wn = await wget(`/items/${made.N}`);
  const wa = await wget(`/items/${made.A}`);
  const onWeb = (wn.data?.collections || []).includes(made.C) && wn.data?.tags?.some((t) => t.tag === "mcp-sync-test-c") && wa.data?.annotationComment === "changed locally";
  log(`web shows the local changes: ${onWeb}`);
  record("local→web: Web shows tag, membership and comment", onWeb, null);
}

async function cleanup() {
  const H2 = { "Zotero-API-Key": WKEY };
  let lmv = Number((await fetch(`${W}/items?limit=1&format=keys`, { headers: H2 })).headers.get("Last-Modified-Version"));
  const keys = [made.A, made.N].filter(Boolean);
  if (keys.length) {
    const r = await fetch(`${W}/items?itemKey=${keys.join(",")}`, { method: "DELETE", headers: { ...H2, "If-Unmodified-Since-Version": String(lmv) } });
    lmv = Number(r.headers.get("Last-Modified-Version")) || lmv;
    log(`cleanup: items ${keys.join(", ")} deleted, HTTP ${r.status}`);
  }
  if (made.C) {
    const r = await fetch(`${W}/collections?collectionKey=${made.C}`, { method: "DELETE", headers: { ...H2, "If-Unmodified-Since-Version": String(lmv) } });
    lmv = Number(r.headers.get("Last-Modified-Version")) || lmv;
    log(`cleanup: collection ${made.C} deleted, HTTP ${r.status}`);
  }
  if (made.N || made.C) {
    await wait("web→local: deletions", settled(lmv, async () => (!made.N || (await lget(`/items/${made.N}`)).status === 404) && (!made.C || (await lget(`/collections/${made.C}`)).status === 404)));
  }
}

let error = null;
try {
  await main();
} catch (e) {
  error = e;
  log(`ERROR: ${e.message}`);
} finally {
  await cleanup().catch((e) => log(`cleanup ERROR: ${e.message} — delete by hand: ${JSON.stringify(made)}`));
}
console.log("\nSummary");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.step}${r.seconds ? ` (${r.seconds.toFixed(1)} s)` : ""}`);
if (error) console.log(`ERROR ${error.message} (steps after it did not run)`);
process.exit(error || results.some((r) => !r.ok) ? 1 : 0);
