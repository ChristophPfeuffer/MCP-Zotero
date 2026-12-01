# Handoff — MCP-Zotero on the Lenovo T450 (prepared 2026-11-30 on the Alienware)

Context: `docs/handoff-text-assessment.md` (section 5) and README "Local API vs Web API". This file is only what is left to do on the T450.

## How to work (Uwe's rules)

- Talk German with Uwe; code, comments and docs in English.
- Step by step: present a plan and wait for Uwe's approval at each step.
- Say "I don't know" rather than guess.
- Never commit — Christoph reviews and commits.
- Zotero group DarTwin = `groups/6606399`.

## Before you start

The changes of 2026-11-30 were made on the Alienware and are **uncommitted** there (Christoph commits). Check with `git log` that they are in the checkout on the T450 — look for `tools/measure-assessment.mjs`, `tools/compare-local-web.mjs`, `workerLimit` in `jobs.js`, `trashOf` in `index.js`. If they are missing: stop and ask Uwe; don't copy files by hand without his OK.

What changed on 2026-11-30 (details in section 5 of the main handoff and in the README):
- Zotero requests of the jobs share 4 slots (Zotero's rule), a buffer of at most n PDFs between loading and the workers, a worker never waits for the follow-up.
- Worker count: at most the machine's **physical** cores (`jobs.js` `workerLimit`, `physicalCores`: Windows via `Win32_Processor.NumberOfCores`).
- Installer `ZOTERO_CONCURRENCY`: automatic = half the physical cores, at least 1, at most a quarter of the memory at 300 MB per worker (`install.js` `automaticConcurrency`). For the T450 (2 physical cores, 16 GB) that is **1**. When the entry already has another value, the installer shows both and asks (Enter = automatic).
- `Backoff`/`Retry-After`/429/503 respected on every read; faster preparing (`itemKey`, parallel pages); job files of finished jobs removed after 7 days.
- One trash rule for the local and the Web API; local mode lists the groups too.

## Steps on the T450

1. **Tests:** `node --test` — on the Alienware 401/401. Report any failure with its output.
2. **Cores:** `node -e "import('./jobs.js').then(m => console.log(m.physicalCores(), JSON.stringify(m.workerLimit())))"`. Expected from the old handoff: 4 logical cores → 2 physical. If it prints something else or `null`: report it (I don't know the T450's exact CPU).
3. **Installer:** run `installWIN.cmd`. The T450's entry has `ZOTERO_CONCURRENCY = 2` from 2026-11-29; the installer shows it next to the automatic value (1) and asks — that is Uwe's choice. Check `install.json` (commit, code hash) afterwards.
4. **Storage:** `ZOTERO_DATA_DIR` in the Claude Desktop config should point to the Zotero data folder (default `%USERPROFILE%\Zotero`); its `storage` folder holds the PDFs. The measurement below reports where the files came from (`files: {local, download}`).
5. **Measurement** (dry run, writes nothing): `node tools/measure-assessment.mjs tools/dartwin-keys-100.json 1,2` — the same 100 DarTwin PDFs (2 books, 98 papers, 1531 pages) as on the Alienware; 3 or more workers are refused on 2 physical cores. Note time, worker utilisation, peak memory, `files`, classes (Alienware: 98 plausible, 1 repaired, 1 plausible+image-only).
6. **Local API** (if Zotero desktop runs there with "Allow other applications … to communicate with Zotero"): `node tools/compare-local-web.mjs` — expected: only `list_libraries` (mode, user library id) differs. Then step 5 again with `--local`.
7. **Write the results** into section 5 of `docs/handoff-text-assessment.md` (as for the Alienware) and tell Uwe.

## Reference: Alienware (i9-11900H, 8 physical / 16 logical cores, 32 GB), 2026-11-30, 100 PDFs, Web API

| Workers | Time | Utilisation | Peak memory |
|---|---|---|---|
| 1 | 43.2 s | 0.99 | ~0.6 GB |
| 4 | 13.6 s | 0.94 | ~1.4 GB |
| 8 | 11.1 s | 0.91 | ~2.5 GB |

Preparing for 100 keys: ~6 s Web, ~0.6 s local. T450, 2026-11-29 (old code, 20 PDFs): 1 worker 30.8 s, 2 → 26.2 s.

## Open, not for this step

- Library type `{type, id}` everywhere (section 5 of the main handoff).
- Writing run (`dryRun: false`): needs committed and installed code and `ZOTERO_WRITE=true` — only with Uwe's go-ahead.
