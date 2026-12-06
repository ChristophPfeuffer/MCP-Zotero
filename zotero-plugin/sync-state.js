// Answers two endpoints on Zotero's local server (see
// docs/design-local-web-sync.md):
// - GET /mcp-zotero/sync-state: Zotero's own sync state of one library,
//   read through Zotero's objects — the Web API version of the last
//   completed sync, objects changed or deleted locally and not uploaded yet,
//   files to upload. Keys and versions only, no item content.
// - POST /mcp-zotero/sync: runs Zotero's own sync for that library, waits
//   for it (up to a timeout) and answers with the state afterwards.
//
// Plain script (no module system): bootstrap.js loads it with
// Services.scriptloader.loadSubScript, the tests (zotero-plugin_test.js) with
// node:vm. It touches no file paths and no OS functions, only the Zotero
// object passed in — the same file runs on macOS and Windows.
//
// Decision: every Zotero function used is checked before the first call; a
//   missing one answers 501 with its name.
// Why: the plugin calls Zotero-internal functions (Zotero.Sync.Data.Local,
//   Zotero.Sync.Runner), not a documented plugin API; machines may run
//   different Zotero versions. The MCP falls back to the Web API on any
//   answer other than 200.
// Alternatives: call and catch — a TypeError deep inside says less than the
//   missing name.
//
// Decision: full text is not reported yet ("notIncluded").
// Why: Zotero.FullText.getUnsyncedContent reads the content and can write
//   to the database; local and Web full text differ for reasons not known
//   yet (design doc, finding 4).

var MCPZoteroSyncState = (function () {
  "use strict";

  const JSON_TYPE = "application/json";

  // [name, getter]: the Zotero functions the answer needs.
  const REQUIRED = [
    ["Zotero.Libraries.get", (Z) => Z.Libraries && Z.Libraries.get],
    ["Zotero.Groups.getLibraryIDFromGroupID", (Z) => Z.Groups && Z.Groups.getLibraryIDFromGroupID],
    ["Zotero.Users.getCurrentUserID", (Z) => Z.Users && Z.Users.getCurrentUserID],
    ["Zotero.DataObjectUtilities.getTypesForLibrary", (Z) => Z.DataObjectUtilities && Z.DataObjectUtilities.getTypesForLibrary],
    ["Zotero.DataObjectUtilities.getObjectsClassForObjectType", (Z) => Z.DataObjectUtilities && Z.DataObjectUtilities.getObjectsClassForObjectType],
    ["Zotero.Sync.Data.Local.getUnsynced", (Z) => Z.Sync && Z.Sync.Data && Z.Sync.Data.Local && Z.Sync.Data.Local.getUnsynced],
    ["Zotero.Sync.Data.Local.getDeleted", (Z) => Z.Sync && Z.Sync.Data && Z.Sync.Data.Local && Z.Sync.Data.Local.getDeleted],
    ["Zotero.Sync.Storage.Local.getFilesToUpload", (Z) => Z.Sync && Z.Sync.Storage && Z.Sync.Storage.Local && Z.Sync.Storage.Local.getFilesToUpload],
    ["Zotero.SyncedSettings.getUnsynced", (Z) => Z.SyncedSettings && Z.SyncedSettings.getUnsynced],
    ["Zotero.Items.getLibraryAndKeyFromID", (Z) => Z.Items && Z.Items.getLibraryAndKeyFromID],
  ];
  // Only POST /mcp-zotero/sync needs this one.
  const REQUIRED_SYNC = [["Zotero.Sync.Runner.sync", (Z) => Z.Sync && Z.Sync.Runner && Z.Sync.Runner.sync]];

  const SYNC_TIMEOUT_DEFAULT_S = 120;
  const SYNC_TIMEOUT_MAX_S = 900;

  function missingFunctions(Zotero, required = REQUIRED) {
    return required.filter(([, get]) => {
      try {
        return typeof get(Zotero) !== "function";
      } catch (e) {
        return true;
      }
    }).map(([name]) => name);
  }

  // "groups/6606399", "group/6606399", "users/0", "users/<own id>" →
  // {type, id, libraryID} or {status, error}.
  function parseLibrary(Zotero, value) {
    const m = /^(groups?|users?)\/(\d+)$/.exec(String(value || "").trim());
    if (!m) return { status: 400, error: `library must look like groups/<id> or users/<id>, got '${value || ""}'` };
    const id = Number(m[2]);
    if (m[1].startsWith("group")) {
      const libraryID = Zotero.Groups.getLibraryIDFromGroupID(id);
      if (!libraryID) return { status: 404, error: `group ${id} is not in this Zotero` };
      return { type: "group", id, libraryID };
    }
    const own = Zotero.Users.getCurrentUserID();
    if (id !== 0 && id !== own) return { status: 404, error: `user ${id} is not this Zotero's user (${own || "none"})` };
    return { type: "user", id: own || 0, libraryID: Zotero.Libraries.userLibraryID };
  }

  function keysOf(objectsClass, ids) {
    const keys = [];
    for (const id of ids || []) {
      const lk = objectsClass.getLibraryAndKeyFromID(id);
      if (lk && lk.key) keys.push(lk.key);
    }
    return keys.sort();
  }

  async function state(Zotero, lib, pluginVersion) {
    const local = Zotero.Sync.Data.Local;
    const library = Zotero.Libraries.get(lib.libraryID);
    const unsynced = {};
    const deleted = {};
    for (const type of Zotero.DataObjectUtilities.getTypesForLibrary(lib.libraryID)) {
      const objectsClass = Zotero.DataObjectUtilities.getObjectsClassForObjectType(type);
      unsynced[type] = keysOf(objectsClass, await local.getUnsynced(type, lib.libraryID));
      deleted[type] = [...((await local.getDeleted(type, lib.libraryID)) || [])].sort();
    }
    unsynced.setting = Object.keys((await Zotero.SyncedSettings.getUnsynced(lib.libraryID)) || {}).length;
    deleted.setting = ((await local.getDeleted("setting", lib.libraryID)) || []).length;
    const filesToUpload = keysOf(Zotero.Items, await Zotero.Sync.Storage.Local.getFilesToUpload(lib.libraryID));
    const runner = Zotero.Sync.Runner || {};
    const lastSync = library.lastSync;
    return {
      plugin: pluginVersion || null,
      zotero: Zotero.version || null,
      library: { type: lib.type, id: lib.id, libraryID: lib.libraryID },
      syncEnabled: runner.enabled === undefined ? null : !!runner.enabled,
      syncInProgress: runner.syncInProgress === undefined ? null : !!runner.syncInProgress,
      // Duck-typed: the Date comes from Zotero's realm, not this script's.
      lastSync: lastSync && typeof lastSync.toISOString === "function" ? lastSync.toISOString() : null,
      libraryVersion: typeof library.libraryVersion === "number" ? library.libraryVersion : null,
      unsynced,
      deleted,
      // As Zotero last recorded it: a file changed on disk counts only once
      // Zotero has checked it (it does so before uploading).
      filesToUpload,
      notIncluded: ["fulltext"],
    };
  }

  const reply = (status, body) => [status, JSON_TYPE, JSON.stringify(body)];

  // Zotero's server calls an endpoint's init(requestData) and sends what it
  // returns: [status, contentType, body].
  async function handle(Zotero, requestData, pluginVersion) {
    try {
      if (Zotero.initializationPromise) await Zotero.initializationPromise;
      const missing = missingFunctions(Zotero);
      if (missing.length) return reply(501, { error: "Zotero functions missing in this Zotero version", missing, zotero: Zotero.version || null, plugin: pluginVersion || null });
      const params = requestData && requestData.searchParams;
      const lib = parseLibrary(Zotero, params && params.get("library"));
      if (lib.error) return reply(lib.status, { error: lib.error });
      return reply(200, await state(Zotero, lib, pluginVersion));
    } catch (e) {
      return reply(500, { error: String((e && e.message) || e) });
    }
  }

  // POST /mcp-zotero/sync, body {"library": "groups/6606399",
  // "timeoutSeconds": 120} (library may also come as ?library=).
  //
  // Decision: Zotero.Sync.Runner.sync({libraries: [id], background: true,
  //   onError}) — Zotero's own sync (data, then files, then full text) for
  //   this library only, without dialogs; errors are collected and returned.
  // Why: the MCP must be sure it works on the Web API's version, also after
  //   many files were added locally and auto-sync has not caught up.
  //   Zotero.Sync.Runner.sync is serial: if a sync is running, this one runs
  //   after it, so the answer always reflects a sync started after the call.
  // Decision: on timeout, answer 202 with the state so far; the sync goes on.
  // Why: a sync with many files can take minutes; cancelling it would leave
  //   Zotero half-synced. The MCP polls GET /mcp-zotero/sync-state until
  //   syncInProgress is false.
  // Alternatives: no trigger, rely on auto-sync (~4–6 s on the Mac mini) —
  //   not enough after bulk imports (Uwe, 2026-12-05).
  async function runSync(Zotero, requestData, pluginVersion) {
    try {
      if (Zotero.initializationPromise) await Zotero.initializationPromise;
      const missing = missingFunctions(Zotero, REQUIRED.concat(REQUIRED_SYNC));
      if (missing.length) return reply(501, { error: "Zotero functions missing in this Zotero version", missing, zotero: Zotero.version || null, plugin: pluginVersion || null });
      const body = requestData && requestData.data && typeof requestData.data === "object" ? requestData.data : {};
      const params = requestData && requestData.searchParams;
      const lib = parseLibrary(Zotero, body.library || (params && params.get("library")));
      if (lib.error) return reply(lib.status, { error: lib.error });
      if (Zotero.Sync.Runner.enabled === false) {
        return reply(409, { error: "Sync is not set up in this Zotero (Settings → Sync)", ...(await state(Zotero, lib, pluginVersion)) });
      }
      const requested = Number(body.timeoutSeconds);
      const timeoutS = Number.isFinite(requested) && requested > 0 ? Math.min(requested, SYNC_TIMEOUT_MAX_S) : SYNC_TIMEOUT_DEFAULT_S;
      const errors = [];
      const start = Date.now();
      const syncing = Promise.resolve(
        Zotero.Sync.Runner.sync({ libraries: [lib.libraryID], background: true, onError: (e) => errors.push(String((e && e.message) || e)) })
      ).then(
        (result) => ({ done: true, result }),
        (e) => {
          errors.push(String((e && e.message) || e));
          return { done: true };
        }
      );
      const delay = Zotero.Promise && Zotero.Promise.delay ? (ms) => Zotero.Promise.delay(ms) : (ms) => new Promise((r) => setTimeout(r, ms));
      const outcome = await Promise.race([syncing, delay(timeoutS * 1000).then(() => ({ done: false }))]);
      const after = await state(Zotero, lib, pluginVersion);
      // Zotero's sync returns false when it did not run (e.g. cancelled).
      if (outcome.done && outcome.result === false && !errors.length) errors.push("Zotero did not run the sync (returned false)");
      after.sync = { done: outcome.done, ok: outcome.done && !errors.length, ms: Date.now() - start, timeoutSeconds: timeoutS, errors };
      return reply(outcome.done ? 200 : 202, after);
    } catch (e) {
      return reply(500, { error: String((e && e.message) || e) });
    }
  }

  return { handle, runSync, parseLibrary, missingFunctions, state };
})();
