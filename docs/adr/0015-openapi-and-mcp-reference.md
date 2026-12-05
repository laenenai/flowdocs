# ADR 0015: OpenAPI reference and generated MCP tool documentation

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** ADR 0008, ADR 0016, ADR 0017

## Context

The HTTP API grew to dozens of routes across health, auth, documents, blocks,
history, translations, comments, and assets. The MCP server exposes fourteen
tools over stdio. Hand-maintained reference docs drift, and agents cannot
discover the contract from an OpenAPI file that omits the tools they use.

## Decision

Serve an OpenAPI 3.1 document and Swagger UI:

- `/openapi.json` — canonical machine-readable spec;
- `/docs` — Swagger UI;
- `/api/openapi.json`, `/api/docs`, `/docs/openapi.json`,
  `/api/docs/openapi.json` — the same surface under the API prefix;
- `/api` — a discovery document with name, version, docs, spec, MCP, health,
  and MCP tool count.

`API_DOCS_ENABLED=false` hides every docs route. A server test scans `api.ts`
and fails if an `/api` route is missing from `docs/openapi.json`.

The MCP tools are documented separately because they are stdio, not HTTP.
`npm run docs:mcp` connects a real MCP client to the server over an in-memory
transport and writes `docs/mcp-tools.json` from `tools/list`.
`npm run docs:mcp:check` fails on drift, and the MCP test compares the
committed manifest with a live introspection. The reference is served at
`/docs/mcp` and `/api/docs/mcp`.

## Consequences

- The REST contract cannot silently drift from the code.
- The MCP reference is the actual host-facing tool contract, not a hand-written
  list.
- Hocuspocus WebSocket sync remains outside OpenAPI and is documented
  separately.
- Adding a route requires updating the spec; adding a tool requires regenerating
  the manifest.
- Docs routes are documentation surface, not part of the API contract.

## References

- `docs/openapi.json`
- `packages/server/src/docs.ts`
- `packages/mcp/src/tool-manifest.ts`
- `README.md` API reference
