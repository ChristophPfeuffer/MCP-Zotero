# MCP-Zotero sync state (Zotero plugin)

A small Zotero plugin that reports Zotero's own sync state on Zotero's local
server, so MCP-Zotero can tell whether the local library matches the Web API
(design: `docs/design-local-web-sync.md`). Status: version 0.2.0, two endpoints;
the MCP does not use it yet (`docs/handoff-mcp-local-web-auto.md`).

`GET http://127.0.0.1:23119/mcp-zotero/sync-state?library=groups/6606399`
(or `users/0`) → the Web API version of Zotero's last completed sync
(`libraryVersion`), keys changed or deleted locally and not uploaded yet,
files to upload, sync enabled / running, last sync time. Keys and versions
only, no item content. Zotero's server refuses requests from web pages.

`POST http://127.0.0.1:23119/mcp-zotero/sync` with JSON
`{"library": "groups/6606399", "timeoutSeconds": 120}` → runs Zotero's own
sync for that library (no dialogs), waits up to the timeout (max 900 s) and
answers with the state afterwards plus `sync {done, ok, ms, errors}`; 202
when the timeout was reached (the sync goes on), 409 when sync is not set up.

## Build and install (macOS and Windows, the same)

The built `.xpi` is committed (`zotero-plugin/dist/`), so a fresh clone can
install it without building. After changing a plugin file or the version in
`manifest.json`, rebuild and commit the new `.xpi` (and remove the old one).

1. `node tools/build-zotero-plugin.mjs` → `zotero-plugin/dist/mcp-zotero-sync-<version>.xpi`
2. Zotero → Tools (Werkzeuge) → Plugins → gear menu → "Install Plugin From
   File…" (Plugin aus Datei installieren…) → choose the `.xpi`.
3. Check: `node tools/check-sync-state.mjs` (prints the plugin's answer,
   compares it with the Web API, says "IN SYNC" or why not; `--sync`
   triggers a sync first).

To remove: Zotero → Tools → Plugins → the plugin → Remove.

The plugin uses no file paths and no OS functions, only Zotero's objects, so
the same `.xpi` runs on macOS and Windows whatever the data folder or
profile path. It is built for Zotero 10.0.x (`strict_min_version` 10.0,
`strict_max_version` 10.0.*): after a major Zotero update, stable Zotero
disables it until `strict_max_version` is raised and the plugin rebuilt
and reinstalled. A Zotero function it needs that is missing answers `501`
with the function's name.

Zotero refuses a plugin whose manifest lacks `applications.zotero.id`,
`update_url` or `strict_max_version` and only says it "may not be
compatible". `update_url` points to `zotero-plugin/updates.json` in the
GitHub repository; the repository is private and the file doesn't exist
yet, so Zotero's update check finds nothing — harmless.

## Tests

`node --test zotero-plugin_test.js` (a fake Zotero object; no Zotero needed).
