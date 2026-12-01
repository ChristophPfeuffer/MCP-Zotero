// Calls every read tool of this checkout once through the Web API and once
// through Zotero desktop's local API (Zotero must be running) and prints,
// tool by tool, whether the answers are the same — and where not.
//
//   node tools/compare-local-web.mjs
//
// Read-only. Reads ZOTERO_API_KEY from Claude Desktop's config (entry
// "zotero"). The calls use DarTwin (groups/6606399) and keys checked on
// 2026-11-30 (see README "Local API vs Web API"). Expected differences:
// list_libraries' mode and the user library's id, and addedBy (the local API
// has no createdByUser) — the rest should be "same".

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = () =>
  process.platform === "win32"
    ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : join(homedir(), ".config", "Claude", "claude_desktop_config.json");

const G = { library_id: "6606399", library_type: "group" };
const CALLS = [
  ["list_libraries", {}],
  ["search_items", { query: "digital twin", limit: 50, ...G }],
  ["search_items everything", { query: "CogTwin", qmode: "everything", limit: 50, ...G }],
  ["item_metadata book", { item_key: "4LR5FVGG", ...G }],
  ["item_metadata trashed-parent PDF", { item_key: "GTHPXP59", ...G }],
  ["get_children book", { item_key: "4LR5FVGG", ...G }],
  ["get_children trashed", { item_key: "W8CZJKRY", ...G }],
  ["get_annotations", { attachment_key: "7DUXQN5N", ...G }],
  ["get_annotations trashed-parent PDF", { attachment_key: "GTHPXP59", ...G }],
  ["list_items_by_added", { added_after: "2026-11-01", top_level_only: false, limit: 100, ...G }],
  ["item_fulltext index", { item_key: "22HM4YKF", ...G }],
  ["item_fulltext query", { item_key: "22HM4YKF", query: "digital twin", ...G }],
  ["item_fulltext outline", { item_key: "22HM4YKF", outline: true, ...G }],
  ["get_document_element", { attachment_key: "22HM4YKF", page: "1", ...G }],
  ["list_item_fields", { item_type: "journalArticle" }],
];

if (process.env.COMPARE_MODE) await child(process.env.COMPARE_MODE, process.env.COMPARE_OUT);
else {
  const dir = mkdtempSync(join(tmpdir(), "compare-"));
  const out = {};
  for (const mode of ["local", "web"]) {
    const file = join(dir, `${mode}.json`);
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, COMPARE_MODE: mode, COMPARE_OUT: file }, encoding: "utf8" });
    if (r.status !== 0) {
      console.error(`${mode} failed: ${(r.stderr || "").trim().split("\n").slice(-3).join(" | ")}`);
      process.exit(1);
    }
    out[mode] = JSON.parse(readFileSync(file, "utf8"));
  }
  rmSync(dir, { recursive: true, force: true });
  const parse = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  };
  const diff = (a, b, path = "", acc = []) => {
    if (acc.length > 12) return acc;
    if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b) || a === null || b === null || typeof a !== "object") {
      if (JSON.stringify(a) !== JSON.stringify(b)) acc.push(`${path || "/"}: local=${JSON.stringify(a)?.slice(0, 120)} | web=${JSON.stringify(b)?.slice(0, 120)}`);
      return acc;
    }
    if (Array.isArray(a) && a.length !== b.length) acc.push(`${path}: length local=${a.length} web=${b.length}`);
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], `${path}/${k}`, acc);
    return acc;
  };
  for (const [label] of CALLS) {
    const l = out.local[label], w = out.web[label];
    const d = diff({ isError: l.isError, content: l.content.map(parse) }, { isError: w.isError, content: w.content.map(parse) }).filter((x) => !/\/addedBy|createdByUser/.test(x));
    console.log(`${d.length ? "DIFF" : "same"}  ${label}  (local ${l.ms} ms, web ${w.ms} ms)`);
    for (const line of d) console.log(`      ${line}`);
  }
  console.log("(addedBy / createdByUser left out: the local API doesn't have them)");
}

async function child(mode, outFile) {
  const env = JSON.parse(readFileSync(configPath(), "utf8")).mcpServers.zotero.env || {};
  process.env.ZOTERO_API_KEY = env.ZOTERO_API_KEY || "";
  if (env.ZOTERO_DATA_DIR) process.env.ZOTERO_DATA_DIR = env.ZOTERO_DATA_DIR;
  process.env.ZOTERO_LOCAL = mode === "local" ? "true" : "false";
  delete process.env.ZOTERO_WRITE;
  const mod = await import(pathToFileURL(join(REPO, "index.js")));
  const sdk = pathToFileURL(join(REPO, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm") + "/").href;
  const { Client } = await import(`${sdk}client/index.js`);
  const { InMemoryTransport } = await import(`${sdk}inMemory.js`);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "compare", version: "1" });
  await client.connect(b);
  const out = {};
  for (const [label, args] of CALLS) {
    const t0 = Date.now();
    try {
      const r = await client.callTool({ name: label.split(" ")[0], arguments: args });
      out[label] = { ms: Date.now() - t0, isError: Boolean(r.isError), content: r.content.map((c) => (c.type === "text" ? c.text : `[${c.type} ${c.mimeType || ""} ${String(c.data || "").length} chars]`)) };
    } catch (e) {
      out[label] = { ms: Date.now() - t0, isError: true, content: [String((e && e.message) || e)] };
    }
  }
  writeFileSync(outFile, JSON.stringify(out));
  await client.close();
  process.exit(0);
}
