# Architecture decision records

ADRs are numbered in the order they were recorded, not chronologically. Each
records a decision that still shapes the platform, with its context,
consequences, and source.

| ADR | Title | Status |
| --- | --- | --- |
| [0001](0001-document-scoped-workflow.md) | Document-scoped workflow ownership | Accepted |
| [0002](0002-modular-workspace.md) | Modular workspace and reusable platform boundaries | Accepted |
| [0003](0003-lexical-extensions-and-block-ids.md) | Lexical extension path and stable block addressing | Accepted |
| [0004](0004-hocuspocus-and-agent-writes.md) | Hocuspocus, Yjs 13, and live-room agent writes | Accepted |
| [0005](0005-markdown-and-flowdoc-json.md) | Markdown for agents, FlowDoc JSON for fidelity | Accepted |
| [0006](0006-server-seeded-postgres-snapshots.md) | Server-seeded state and Postgres snapshot persistence | Accepted |
| [0007](0007-comments-marks-and-backend-bodies.md) | Comments — Yjs marks, backend bodies, adapter boundary | Accepted |
| [0008](0008-live-comments-sse.md) | Live comments through authenticated SSE | Proposed |
| [0009](0009-editor-overlays-and-styles.md) | Editor chrome as portal overlays and namespaced styles | Accepted |
| [0010](0010-append-only-history.md) | History as an append-only Yjs snapshot log | Accepted |
| [0011](0011-read-only-translation.md) | Translation as a read-only cached block projection | Accepted |
| [0012](0012-jwt-roles-and-enforcement.md) | JWT document roles, capabilities, and Hocuspocus enforcement | Accepted |
| [0013](0013-envelope-encryption.md) | Envelope encryption for documents, history, and images | Accepted |
| [0014](0014-host-anchors-and-image-annotations.md) | Host anchors and image annotations stay host-owned | Accepted |
| [0015](0015-openapi-and-mcp-reference.md) | OpenAPI reference and generated MCP tool documentation | Accepted |
| [0016](0016-buckets-and-path-scoped-access.md) | Buckets, keys, and path-scoped access | Accepted |
| [0017](0017-flowdoc-import-export.md) | FlowDoc import/export container | Accepted; review gated |
| [0018](0018-locked-blocks-are-sealed.md) | Locked blocks are server-owned sealed content | Accepted; not implemented |
| [0019](0019-versioned-migrations.md) | Versioned SQL migrations with AUTO_MIGRATE and a CLI | Accepted |
| [0020](0020-single-region-document-affinity.md) | Single-region deployment with document affinity | Accepted; fallback model (superseded for deployment by the Redis fan-out design) |
| [0021](0021-ci-and-executable-verification.md) | CI and executable verification | Accepted |
| [0022](0022-defer-yjs-14-migration.md) | Defer the Yjs 14 migration | Accepted |

## Mapping from the MVP decision log

`docs/DECISION_LOG.md` remains the chronological MVP narrative. Its substantive
decisions map to ADRs as follows:

| Decision log | ADR |
| --- | --- |
| D1 product shape | 0002 |
| D2 Lexical extension path | 0003 |
| D3 Hocuspocus + Yjs 13 | 0004 |
| D4 block IDs | 0003 |
| D5 Markdown interchange | 0005 |
| D6 server seed | 0006 |
| D7 Postgres snapshots | 0006 |
| D8 agent writes through Hocuspocus | 0004, 0020 |
| D9 self-asserted actor identity | 0012 (superseded) |
| D10 MCP as a thin client | 0002 |
| D11 development ports | Remains in `README.md`; environment-specific |
| D12 comments adapter | 0007 |
| D13 editor overlays | 0009 |
| D14 dev Docker, optional full stack | 0021 |
| D15 executable verification | 0021 |
| D16 namespaced CSS | 0009 |
| D17 append-only history | 0010 |
| D18 playground affordances | 0009 |
| D19 read-only translation | 0011 |

Later decisions are recorded directly in the ADRs: live comments (0008),
encryption and assets (0013), host anchors and annotations (0014), OpenAPI and
MCP docs (0015), buckets (0016), FlowDoc import/export (0017), sealed blocks
(0018), migrations (0019), deployment topology (0020), CI (0021), and the Yjs
13 deferral (0022).
