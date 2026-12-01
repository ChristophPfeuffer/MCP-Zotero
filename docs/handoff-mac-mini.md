# Handoff — MCP-Zotero on the Mac mini (prepared 2026-11-30 on the Alienware)

Context: `docs/handoff-text-assessment.md` (section 5) and README "Local API vs Web API". This file is only what is left to do on the Mac mini. Nothing has been checked on the Mac mini so far: neither the installer (`installMAC.command`) nor a measurement.

## How to work (Uwe's rules)

- Talk German with Uwe; code, comments and docs in English.
- Step by step: present a plan and wait for Uwe's approval at each step.
- Say "I don't know" rather than guess.
- Never commit — Christoph reviews and commits.
- Zotero group DarTwin = `groups/6606399`.

## Before you start

The changes of 2026-11-30 were made on the Alienware and are **uncommitted** there (Christoph commits). Check with `git log` that they are in the checkout on the Mac mini — look for `tools/measure-assessment.mjs`, `tools/compare-local-web.mjs`, `workerLimit` in `jobs.js`, `trashOf` in `index.js`. If they are missing: stop and ask Uwe.

What changed on 2026-11-30: see `docs/handoff-t450.md` ("Before you start") — the same list.

## Unknown on the Mac mini — find out, don't assume

- Its CPU, cores and memory. `sysctl -n hw.physicalcpu hw.logicalcpu hw.memsize machdep.cpu.brand_string`.
- **Apple Silicon has performance and efficiency cores.** `physicalCores()` in `jobs.js` uses `sysctl -n hw.physicalcpu`, which counts both kinds. Whether workers on efficiency cores help or slow the job down: I don't know — measure it (`sysctl -n hw.perflevel0.physicalcpu` gives the performance cores alone, on Apple Silicon). If the limit should count only performance cores, that is a decision for Uwe.
- Node version and path (the installer's Node handling on macOS: README "Installation").
- Where Claude Desktop's config is: `~/Library/Application Support/Claude/claude_desktop_config.json` (the tools in `tools/` read it from there).
- Where Zotero's data folder is (default `~/Zotero`, with `storage`).

## Steps on the Mac mini

1. **Tests:** `node --test` — on the Alienware 401/401. The real-PDF tests need `pdfjs-dist` and the canvas (installed by `npm ci`). Report any failure with its output.
2. **Cores:** `node -e "import('./jobs.js').then(m => console.log(m.physicalCores(), JSON.stringify(m.workerLimit())))"` and compare with `sysctl` above.
3. **Installer:** run `installMAC.command` (never checked so far). Check: the Claude Desktop entry `zotero` (absolute Node path, `ZOTERO_CONCURRENCY` = automatic: half the physical cores, at least 1, at most a quarter of the memory — another value already in the entry is shown next to it and the installer asks; `ZOTERO_DATA_DIR`), `install.json` (commit, code hash), Claude Desktop starts the server.
4. **Storage:** `ZOTERO_DATA_DIR` points to the Zotero data folder; the measurement reports where the files came from (`files: {local, download}`). If the PDFs aren't local, they are downloaded (slower, more Zotero requests) — note it.
5. **Measurement** (dry run, writes nothing): `node tools/measure-assessment.mjs tools/dartwin-keys-100.json 1,2,4,<physical cores>` — the same 100 DarTwin PDFs as on the Alienware. If the Mac has efficiency cores, also measure the count of performance cores. Note time, utilisation, peak memory, `files`, classes (Alienware: 98 plausible, 1 repaired, 1 plausible+image-only).
6. **Local API** (Zotero desktop running, "Allow other applications on this computer to communicate with Zotero" on): `node tools/compare-local-web.mjs` — expected: only `list_libraries` (mode, user library id) differs. Then step 5 with `--local`.
7. **Write the results** into section 5 of `docs/handoff-text-assessment.md` and tell Uwe.

## Reference: Alienware (i9-11900H, 8 physical / 16 logical cores, 32 GB), 2026-11-30, 100 PDFs, Web API

| Workers | Time | Utilisation | Peak memory |
|---|---|---|---|
| 1 | 43.2 s | 0.99 | ~0.6 GB |
| 4 | 13.6 s | 0.94 | ~1.4 GB |
| 8 | 11.1 s | 0.91 | ~2.5 GB |

Preparing for 100 keys: ~6 s Web, ~0.6 s local. Once, a run with 8 workers ended with an internal V8 error (`Check failed: jit_page_->allocations_.erase(addr) == 1`); three repeats ran clean — cause unknown. If it happens on the Mac too, note it.

## Open, not for this step

- Library type `{type, id}` everywhere (section 5 of the main handoff).
- Writing run (`dryRun: false`): only with Uwe's go-ahead.
