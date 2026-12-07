// Builds the Zotero plugin (zotero-plugin/) into an .xpi — a zip with
// manifest.json, bootstrap.js and sync-state.js at its root:
//
//   node tools/build-zotero-plugin.mjs
//
// → zotero-plugin/dist/mcp-zotero-sync-<version>.xpi. Install it in Zotero:
// Tools → Plugins → gear menu → "Install Plugin From File…" (the same on
// macOS and Windows).
//
// Decision: the zip is written here with node:zlib, no zip command and no
//   package.
// Why: Windows has no `zip` command; three small files don't justify a
//   dependency.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, crc32 } from "node:zlib";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_DIR = join(REPO, "zotero-plugin");
export const PLUGIN_FILES = ["manifest.json", "bootstrap.js", "sync-state.js"];

// A zip archive of [{name, data: Buffer}] (deflate, no extra fields).
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // 1980-01-01 00:00: a fixed date keeps the build reproducible.
  const time = 0;
  const date = (1 << 5) | 1;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// A plugin file as it goes into the .xpi: line endings normalized to LF.
// Decision: normalize. Why: git checks the files out with CRLF on Windows
//   (.gitattributes: text=auto); without this the same commit gives a
//   different .xpi on Windows and macOS, and the installer's "is the
//   committed .xpi current?" check would warn on one of them.
export function pluginFile(name) {
  return Buffer.from(readFileSync(join(PLUGIN_DIR, name), "utf8").replace(/\r\n/g, "\n"), "utf8");
}

// The .xpi in memory: {version, name, data}. name is the file name in dist/.
export function xpiData() {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, "manifest.json"), "utf8"));
  const entries = PLUGIN_FILES.map((name) => ({ name, data: pluginFile(name) }));
  return { version: manifest.version, name: `mcp-zotero-sync-${manifest.version}.xpi`, data: zip(entries) };
}

// Builds the .xpi into outDir (default zotero-plugin/dist) and returns its path.
export function buildXpi(outDir = join(PLUGIN_DIR, "dist")) {
  const { name, data } = xpiData();
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, name);
  writeFileSync(file, data);
  return file;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(buildXpi());
}
