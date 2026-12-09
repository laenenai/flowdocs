# ADR 0002: Modular workspace and reusable platform boundaries

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0003, ADR 0004, ADR 0008, ADR 0015

## Context

The product is not a single sandbox app. The server, the editor, and the agent
surface must be reusable by other projects, and the web app is a consumer of
the same packages. A single application would make those boundaries accidental
and couple agent access to the browser code.

## Decision

Build an npm workspace with four packages:

- `packages/server` — standalone HTTP API and Hocuspocus server.
- `packages/react` — reusable `<CollaborativeEditor>` and adapter interfaces.
- `packages/mcp` — stdio MCP server for agents.
- `apps/flowdoc-app/web` — the Go app SPA client (the former `apps/web` sandbox was retired in the tree v1 reset).

The MCP server is a thin client of the HTTP API. It never touches Postgres or
the Yjs room directly, so auth, validation, permissions, and live-update
behaviour remain in one server policy boundary.

## Consequences

- Package boundaries are explicit and each package builds independently.
- The editor can be embedded in a host app without adopting the sandbox.
- Agents inherit the same REST contract as humans.
- More manifests and build configuration than a one-app sandbox needs.
- The MCP server requires the API server to be running; a hosted MCP transport
  is later work, not a rewrite of the tools.

## References

- `docs/DECISION_LOG.md` D1, D10
- `docs/PLATFORM.md`
