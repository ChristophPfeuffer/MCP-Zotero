// Asks the Zotero plugin (zotero-plugin/) for a library's sync state and
// compares it with the Web API:
//
//   node tools/check-sync-state.mjs [library] [--sync]   (default groups/6606399)
//
// --sync first asks the plugin to run Zotero's sync for the library
// (POST /mcp-zotero/sync, waits up to 120 s) and prints how long it took.
//
// Read-only. Zotero must be running with the plugin installed. Reads
// ZOTERO_API_KEY from Claude Desktop's config (entry "zotero"), as
// compare-local-web.mjs does. Prints the plugin's answer, the Web API's
// Last-Modified-Version, the keys changed on the server since Zotero's last
// sync, and a verdict: in sync, or why not.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const doSync = args.includes("--sync");
const library = args.find((a) => !a.startsWith("--")) || "groups/6606399";
const configPath =
  process.platform === "win32"
    ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : join(homedir(), ".config", "Claude", "claude_desktop_config.json");

let apiKey = "";
try {
  apiKey = JSON.parse(readFileSync(configPath, "utf8")).mcpServers.zotero.env.ZOTERO_API_KEY || "";
} catch (e) {
  console.error(`No ZOTERO_API_KEY in ${configPath}: ${e.message}`);
  process.exit(1);
}

const timed = async (fn) => {
  const t = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - t) };
};

if (doSync) {
  const s = await timed(async () => {
    const res = await fetch("http://127.0.0.1:23119/mcp-zotero/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ library, timeoutSeconds: 120 }) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }).catch((e) => ({ value: { status: 0, body: { error: e.message } }, ms: 0 }));
  console.log(`sync: HTTP ${s.value.status} in ${s.ms} ms`, JSON.stringify(s.value.body.sync || s.value.body.error || s.value.body));
}

const local = await timed(async () => {
  const res = await fetch(`http://127.0.0.1:23119/mcp-zotero/sync-state?library=${encodeURIComponent(library)}`);
  const text = await res.text();
  return { status: res.status, text };
}).catch((e) => ({ value: { status: 0, text: String(e.message) }, ms: 0 }));

console.log(`plugin: HTTP ${local.value.status} in ${local.ms} ms`);
if (local.value.status !== 200) {
  console.log(local.value.text);
  console.log(local.value.status === 404 ? "→ plugin not installed (or library unknown)" : "→ no usable answer; the MCP would use the Web API");
  process.exit(1);
}
const state = JSON.parse(local.value.text);
console.log(JSON.stringify(state, null, 2));
// The Web API knows the user library by the user's ID, not by 0.
const webLibrary = `${state.library.type}s/${state.library.id}`;

const web = await timed(async () => {
  const res = await fetch(`https://api.zotero.org/${webLibrary}/items?limit=1&format=keys`, { headers: { "Zotero-API-Key": apiKey, "Zotero-API-Version": "3" } });
  return Number(res.headers.get("Last-Modified-Version"));
});
console.log(`Web Last-Modified-Version: ${web.value} in ${web.ms} ms`);

const pending = [
  ...Object.entries(state.unsynced).flatMap(([t, v]) => (Array.isArray(v) ? v.map((k) => `${t} ${k} changed locally`) : v ? [`${v} setting(s) changed locally`] : [])),
  ...Object.entries(state.deleted).flatMap(([t, v]) => (Array.isArray(v) ? v.map((k) => `${t} ${k} deleted locally`) : v ? [`${v} setting(s) deleted locally`] : [])),
  ...state.filesToUpload.map((k) => `file of ${k} to upload`),
];

if (state.libraryVersion !== web.value) {
  const since = state.libraryVersion;
  const [changed, deleted] = await Promise.all([
    fetch(`https://api.zotero.org/${webLibrary}/items?since=${since}&format=versions&includeTrashed=1`, { headers: { "Zotero-API-Key": apiKey } }).then((r) => r.json()),
    fetch(`https://api.zotero.org/${webLibrary}/deleted?since=${since}`, { headers: { "Zotero-API-Key": apiKey } }).then((r) => r.json()),
  ]);
  console.log(`changed on the server since ${since}: ${Object.keys(changed).length} items`, Object.keys(changed).slice(0, 20));
  console.log(`deleted on the server since ${since}:`, Object.fromEntries(Object.entries(deleted).map(([t, v]) => [t, v.length])));
}

if (state.libraryVersion === web.value && !pending.length) console.log("verdict: IN SYNC — local reads would be safe");
else {
  console.log("verdict: NOT IN SYNC");
  if (state.libraryVersion !== web.value) console.log(`- Zotero synced up to ${state.libraryVersion}, the Web API is at ${web.value}`);
  for (const p of pending.slice(0, 20)) console.log(`- ${p}`);
  if (pending.length > 20) console.log(`- … ${pending.length - 20} more`);
}
