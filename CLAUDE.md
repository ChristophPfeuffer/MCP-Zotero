# Notes for AI assistants working in this repository

## Output schemas: keep them in step with the tools

Every tool that answers in JSON declares the shape of its answer:
`outputSchemas` in `index.js`, section "Output schemas". The schemas are
documentation (printed by `node index.js --list-tools`), not part of the MCP
answer, and not checked at runtime. Only the tests check them, so they only
stay right if you keep them in step.

- **Changing what a tool returns** (adding, renaming or removing a property,
  changing a type): update that tool's entry in `outputSchemas` in the same
  change.
- **New tool that answers in JSON:** add an entry to `outputSchemas`. A tool
  with plain-text answers gets no schema and is listed in
  `TOOLS_WITHOUT_OUTPUT_SCHEMA` in `index_test.js`.
- **Check:** run `npm test` (the tests call the tools through an MCP client
  and check every JSON answer against its schema), then
  `node index.js --list-tools` to see the schemas.
- Don't switch the tools to MCP `outputSchema`/`structuredContent` without
  asking: it was decided against (README, "Output (JSON)").

Details: README, section "Maintenance: output schemas".

## Shared installer files

`installer/install-lib.cjs` and its tests are shared with other installers
(e.g. MCP-Bridge-Obsidian). A change here has to be copied there.
