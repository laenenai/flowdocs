# Glossary

Terms are listed in the sense FlowDoc uses them. Links point at the detailed
guide.

| Term | Meaning |
| --- | --- |
| **Acceptance** | The reviewer action that accepts one section at its submitted digest, or accepts the whole tree once every required section is accepted and passes its blocking checks. Recorded as a durable sign-off. See [Tree requirements and review](concepts.md#tree-requirements-and-review). |
| **ACL** | The tree template's role map: each role has a label and a capability set. Placement-level ACLs may narrow it for a subtree. See [ACL and capabilities](templates.md#acl-and-capabilities). |
| **Actor** | The person or agent behind a request or edit: `{id, name, color?}`. It always comes from verified JWT claims; `X-Actor-*` headers are ignored. |
| **Address** | A document's S3-style location: `bucket/key`, for example `acme/contracts/msa`. The UUID remains the stable id. |
| **Authoring policy** | The per-node rule set for add/rename/move/remove: `presence`, `removal`, `addChildren`, `minChildren`, `maxChildren`, `renamable`, and `movable`. The server returns the allowed actions; clients never infer them. |
| **Base role** | The document-wide role in the JWT: `viewer`, `editor`, `reviewer`, or `owner`. It is combined with verified `treeGrants` and the pinned tree ACL. See [Roles and capabilities](concepts.md#roles-and-capabilities). |
| **Block** | An addressable content node in a section content document: paragraph, heading, list, table, quote, divider, image, anchor, etc. A block has a stable `blockId`. Tree structure is not returned as blocks. |
| **Block id** | The stable identifier from Lexical's `BlockIdExtension`. Used by REST, MCP, comments, locks, history restore, and the section digest. It survives edits and moves. |
| **Bucket** | A namespace for documents, matching `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`. A token is scoped to one bucket; a service-admin JWT may name a bucket for collection administration. |
| **Capability** | One of `read`, `comment`, `edit`, `review`, or `manage_tree`. Resolved from the pinned tree ACL for the caller's role and checked by the policy resolver. |
| **Check** | A deterministic rule owned by a section type, targeting one of its blocks: `block_present`, `block_filled`, `block_min_words`, `table_min_rows`, or `table_required_cells`. Blocking checks gate submission; advisory checks do not. See [Checks](templates.md#checks). |
| **Check severity** | `blocking` (default) or `advisory`. |
| **Comment thread** | A backend-owned discussion anchored to a text mark or an image pin. The document stores only the thread id. Threads can be resolved and can be marked blocking by a reviewer. |
| **Digest** | A SHA-256 over canonical JSON. A **section digest** covers the section's ordered block projection; a **template manifest hash** covers the canonical schema-1 tree manifest. |
| **Document** | A live collaborative Yjs document with a UUID, an address, encrypted state, history, comments, and (for a tree container) a pinned tree template. |
| **Document kind** | Every created document is a `tree` container. Each section node owns one section content document. |
| **DEK** | Data encryption key. Each document has a random DEK, wrapped by the key provider; each asset rendition has its own DEK. |
| **Envelope encryption** | Encrypting data with a DEK and wrapping the DEK with a master key/provider (OpenBao Transit in production, a local AES key in development). |
| **Hocuspocus** | The WebSocket collaboration server used for Yjs synchronization, awareness, and persistence. FlowDoc pins Hocuspocus 4.9 and Yjs 13. |
| **Key** | The path part of a document address. NFC-normalized UTF-8, ≤1024 bytes, no control characters or empty/`.`/`..` segments. |
| **Lock** | A server-owned flag on a `readonly` section block. A locked block cannot be edited or removed through the editor, REST, agents, or history restore until an authorised actor unlocks it. Lock/unlock events are audited. See [Section digests and locks](concepts.md#section-digests-and-locks). |
| **Manifest** | The validated JSON form of a schema-1 tree template: id, version, locale, labels, ACL, authoring policy, workflow, section types, blocks, checks, and placements. YAML/JSON is the authoring format; the registry stores canonical JSON. |
| **Markdown** | CommonMark + GFM through `@lexical/mdast`, used for agent/document interchange. Lossy for editor-only state such as underline, colors, merged cells, and column widths. |
| **MCP** | Model Context Protocol. FlowDoc's stdio MCP server exposes 23 tools that call the HTTP API. See [MCP guide](mcp.md). |
| **Placement** | A node in the template's initial tree graph: `key`, `type`, `label`, optional `acl`/`authoring`, and `children`. Creating a tree materializes placements as section nodes. |
| **Prefix** | A folder-boundary token scope, `""` or ending in `/`. `/contracts/` does not match `/contracts-secret/`. |
| **Projection** | A derived, reviewable view computed from the live tree and pinned manifest. The tree requirements projection includes state, sections, blocks, checks, sign-offs, and allowed actions. It is a hint; the server enforces. |
| **Read-only block** | A section-type block declared `readonly: true`. It starts locked and needs an explicit unlock under the section type's override policy. |
| **Requirements** | The reviewer-facing tree projection returned by `GET /api/documents/:id/tree/requirements`. Not a second source of truth. |
| **Revision** | A stored history version of a document. History is append-only; restoring appends a new version. |
| **Room** | A Hocuspocus document room, named by a section content document UUID. A room holds the live Yjs state for one section. |
| **Section** | A tree node that owns one Lexical content document and a section type. Its label is structural; its blocks, checks, review mode, and locks come from the type. |
| **Section status** | `draft`, `submitted`, `accepted`, `returned`, or `changed`. Derived from the submission and content, with `changed` recorded durably after an edit. |
| **Sign-off** | A reviewer decision on one section: `accept`, `return`, or `reopen`, with the digest, workflow id/version, reviewer, optional reason, and timestamp. Append-only. |
| **Template** | An immutable, versioned schema-1 tree manifest with section types, placements, ACL, authoring policy, and an optional workflow. Published with the CLI or HTTP API and pinned by trees. |
| **Template scope** | `deployment` (visible everywhere, `bucket = NULL`) or `bucket` (visible only in that bucket). |
| **Tree** | The reviewable structure over section content documents. It has a stable UUID, an S3-style address, a pinned template, an optimistic `treeVersion`, and a filtered snapshot per caller. |
| **Tree grant** | A verified JWT claim naming a tree, bucket, prefix, and role. It authorizes tree participation; node capabilities come from the pinned ACL. |
| **Tree version** | A monotonically increasing version advanced by every structural mutation. Mutations require `If-Match: "tree-<n>"`; history stores one immutable snapshot per version. |
| **Workflow** | The pinned review state machine. V1 ships `flowdoc/single-review` version 1 with submit, accept, return, reopen, and tree-level transitions. Unknown ids/versions fail closed. |
| **Yjs** | The CRDT library that holds live document state. Postgres stores encrypted Yjs snapshots; Hocuspocus transports updates. |
