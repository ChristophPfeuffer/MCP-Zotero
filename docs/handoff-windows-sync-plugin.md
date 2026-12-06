# Handoff — sync-state plugin on Windows (prepared 2026-12-05 on the Mac mini)

Context: `docs/design-local-web-sync.md` (design, findings, Mac results) and
`zotero-plugin/README.md`. This file is only the Windows test run. The first
draft was finalised on the Mac; Windows checks that the same plugin and
tools work there unchanged.

## How to work (Uwe's rules)

- Talk German with Uwe; code, comments and docs in English.
- Step by step: present a plan and wait for Uwe's approval at each step.
- Say "I don't know" rather than guess.
- Never commit — Christoph reviews and commits.
- Zotero group DarTwin = `groups/6606399`.

## Before you start

The files of 2026-12-05 were made on the Mac mini and are **uncommitted**
there (Christoph commits). Check that the Windows checkout
(`C:\Users\chris\GitHub\MCP-Zotero`) has them: `zotero-plugin\`
(`manifest.json`, `bootstrap.js`, `sync-state.js`, `README.md`),
`tools\build-zotero-plugin.mjs`, `tools\check-sync-state.mjs`,
`tools\test-sync-plugin.mjs`, `zotero-plugin_test.js`,
`docs\design-local-web-sync.md`. If they are missing: stop and ask Uwe;
don't copy files by hand without his OK.

## Steps on Windows

1. **Tests:** `node --test zotero-plugin_test.js` — 12/12 on the Mac. Then
   `node --test` (whole suite). Report failures with their output.
2. **Zotero version:** Zotero → Help → About. The plugin is built for
   10.0.x (`strict_max_version` `10.0.*`). Alienware had 10.0.8 on
   2026-11-30. On anything other than 10.0.x: stop and tell Uwe.
3. **Build:** `node tools\build-zotero-plugin.mjs` →
   `zotero-plugin\dist\mcp-zotero-sync-0.2.0.xpi`. Compare its SHA-256 with
   the Mac build (`certutil -hashfile <file> SHA256`); the build is
   reproducible, so the same sources must give the same hash. Mac hash: ask
   Uwe or Christoph to run `shasum -a 256` there — not recorded here,
   because the sources may still change before the commit.
4. **Install** (Uwe, by hand): Zotero → Tools → Plugins → gear menu →
   "Install Plugin From File…" → the `.xpi`. On the Mac this took < 1 s.
   If Zotero refuses with "may not be compatible": see
   `zotero-plugin/README.md` (required manifest keys) and report.
5. **Check, read-only:** `node tools\check-sync-state.mjs` and
   `node tools\check-sync-state.mjs users/0`. Expected: HTTP 200 in some
   ms, `libraryVersion` = Web `Last-Modified-Version`, "IN SYNC".
   Mac: 20–25 ms, DarTwin 13202 = 13202, user library 4409 = 4409.
   Then `node tools\check-sync-state.mjs --sync` (triggers Zotero's sync;
   Mac: 200 in 0.5–0.9 s, `ok: true`).
6. **Round trip, writes to DarTwin** (only with Uwe's go-ahead; he must
   click "Allow" once in Zotero): `node tools\test-sync-plugin.mjs`.
   Creates a test collection, a test note and a test annotation on
   `7DUXQN5N`, changes them on the Web and locally, deletes everything at
   the end (also after an error). Needs the API key with write access to
   DarTwin (Uwe enabled it on 2026-12-05). Expected: all PASS; Mac:
   Web → local 4.4–6.0 s, local → Web 3.6–3.9 s.
7. **Write the results** into `docs/design-local-web-sync.md` (section
   "Plugin on the Mac mini" → add a Windows section) and tell Uwe.

## What is Windows-specific here

Nothing in the plugin: it uses only Zotero's objects, no paths. The tools
read the API key from `%APPDATA%\Claude\claude_desktop_config.json` (entry
`zotero`). The build script writes the zip itself (no `zip` command). If
anything behaves differently from the Mac, that is the finding.

## Open, not for this step

- MCP side (`ZOTERO_SOURCE=auto`) for the bulk tools.
- Full text (`notIncluded`).
