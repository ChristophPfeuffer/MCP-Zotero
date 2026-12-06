// Zotero plugin "MCP-Zotero sync state": registers GET /mcp-zotero/sync-state
// and POST /mcp-zotero/sync on Zotero's local server (127.0.0.1:23119). See
// sync-state.js and docs/design-local-web-sync.md.
//
// Zotero's server already refuses requests from web pages (a browser user
// agent or an Origin header without Zotero's own headers), so the endpoints
// add no check of their own.

/* global Zotero, Services */

const ENDPOINTS = ["/mcp-zotero/sync-state", "/mcp-zotero/sync"];

function install() {}

function uninstall() {}

function startup({ version, rootURI }) {
  const scope = { Zotero };
  Services.scriptloader.loadSubScript(rootURI + "sync-state.js", scope);
  const syncState = scope.MCPZoteroSyncState;

  function SyncStateEndpoint() {}
  SyncStateEndpoint.prototype = {
    supportedMethods: ["GET"],
    // One parameter: Zotero passes {method, pathname, searchParams, headers, data}.
    init: function (requestData) {
      return syncState.handle(Zotero, requestData, version);
    },
  };
  Zotero.Server.Endpoints["/mcp-zotero/sync-state"] = SyncStateEndpoint;

  function SyncEndpoint() {}
  SyncEndpoint.prototype = {
    supportedMethods: ["POST"],
    // Zotero parses an application/json body into requestData.data.
    init: function (requestData) {
      return syncState.runSync(Zotero, requestData, version);
    },
  };
  Zotero.Server.Endpoints["/mcp-zotero/sync"] = SyncEndpoint;
  Zotero.debug(`MCP-Zotero sync state ${version}: ${ENDPOINTS.join(", ")} registered`);
}

function shutdown() {
  if (typeof Zotero === "undefined" || !Zotero.Server || !Zotero.Server.Endpoints) return;
  for (const path of ENDPOINTS) delete Zotero.Server.Endpoints[path];
}
