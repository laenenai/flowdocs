# Glossary

Terms are listed in the sense FlowDoc uses them. Links point at the detailed
guide.

| Term | Meaning |
| --- | --- |
| **Acceptance** | The reviewer action that pins a document's current manifest digest as reviewed. Acceptance is recorded as a lifecycle event; later content edits derive `reopened`. See [Digests and acceptance](concepts.md#digests-and-acceptance). |
| **ACL** | The optional schema-2 template map of named roles to per-section capabilities. Named roles are carried in the token's `templateRoles` claim and can only add to the base role. See [ACL roles](templates.md#acl-roles-and-capabilities-schema-2). |
| **Actor** | The person or agent behind a request or edit: `{id, name, color?}`. In JWT mode it comes from verified claims; in dev mode it can come from `X-Actor-*` headers. |
| **Address** | A document's S3-style location: `bucket/key`, for example `acme/contracts/msa`. The UUID remains the stable id. |
| **Base role** | The document-wide role in the JWT: `viewer`, `commenter`, `editor`, `reviewer`, or `owner`. It is a floor; named template roles add capabilities. See [Roles and capabilities](concepts.md#roles-and-capabilities). |
| **Block** | An addressable content node in a document: paragraph, heading, list, table, quote, divider, image, anchor, etc. A block has a stable `blockId`. Section wrappers are structure, not blocks. |
| **Block id** | The stable identifier from Lexical's `BlockIdExtension`. Used by REST, MCP, comments, locks, history restore, and the digest. It survives edits and moves. |
| **Bucket** | A namespace for documents, matching `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`. A token is scoped to one bucket (or the service wildcard). |
| **Capability** | One of `read`, `comment`, `write`, `review`. Capabilities are granted by the base role and by template ACL roles, then checked by the policy resolver. |
| **Check** | A deterministic rule in a template manifest, targeting a required block: `block_present`, `block_filled`, `block_min_words`, `table_min_rows`, or `table_required_cells`. Blocking checks gate submission/acceptance; advisory checks do not. See [Checks](templates.md#checks). |
| **Check severity** | `blocking` (default) or `advisory`. An unknown check kind is always treated as blocking. |
| **Comment thread** | A backend-owned discussion anchored to a text mark or an image pin. The document stores only the thread id. Threads can be resolved and can be marked blocking by a reviewer. |
| **Digest** | A SHA-256 over canonical JSON. A **block digest** covers one block's projection (and its section in schema 2); a **manifest digest** covers the template id/version and the ordered block tuples, plus section structure for `digestVersion: 2`. |
| **Document** | A live collaborative Yjs document with a UUID, an address, encrypted state, history, comments, and optional template pinning. |
| **Document status** | `draft`, `ready`, `submitted`, `accepted`, `returned`, or `reopened`. Derived partly from content and sign-offs; transitions are pinned to the workflow. |
| **DEK** | Data encryption key. Each document has a random DEK, wrapped by the key provider; each asset rendition has its own DEK. |
| **Envelope encryption** | Encrypting data with a DEK and wrapping the DEK with a master key/provider (OpenBao Transit in production, a local AES key in development). |
| **FlowDoc archive (`.flowdoc`)** | A versioned ZIP containing the Lexical `SerializedEditorState`, comments, optional history, and assets. Two profiles: `archive` (owner backup) and `content` (read/interchange). Exported bytes are plaintext. |
| **Hocuspocus** | The WebSocket collaboration server used for Yjs synchronization, awareness, and persistence. FlowDoc pins Hocuspocus 4.9 and Yjs 13. |
| **Key** | The path part of a document address. NFC-normalized UTF-8, ≤1024 bytes, no control characters or empty/`.`/`..` segments. |
| **Lock** | A server-owned flag on a `readonly` template block. A locked block cannot be edited or removed through the editor, REST, agents, or history restore until an authorised actor unlocks it. Lock/unlock events are audited. See [Locks](concepts.md#locks-and-read-only-blocks). |
| **Manifest** | The validated JSON form of a template: schema, id, version, locale, labels, workflow, sections, ACL, blocks, and checks. YAML/JSON is the authoring format; the registry stores canonical JSON. |
| **Markdown** | CommonMark + GFM through `@lexical/mdast`, used for agent/document interchange. Lossy for editor-only state such as underline, colors, merged cells, and column widths. |
| **MCP** | Model Context Protocol. FlowDoc's stdio MCP server exposes 28 tools that call the HTTP API. See [MCP guide](mcp.md). |
| **Named role** | A role declared in a template `acl` and assigned to a person in the token's `templateRoles` claim. It grants capabilities only for the pinned template id and declared sections. |
| **Prefix** | A folder-boundary token scope, `""` or ending in `/`. `/contracts/` does not match `/contracts-secret/`. |
| **Projection** | A derived, reviewable view computed from the live document and template. The requirements projection includes status, sections, blocks, checks, comments, workflow, and allowed actions. It is a hint; the server enforces. |
| **Read-only block** | A schema-2 block declared `readonly: true`. It starts locked, must seed content, and must satisfy its own blocking checks at publish time. |
| **Requirements** | The reviewer-facing projection returned by `GET /api/documents/:id/requirements`. Not a second source of truth. |
| **Revision** | A stored history version of a document. History is append-only; restoring appends a new version. |
| **Room** | A Hocuspocus document room, named by the document UUID. A room holds the live Yjs state for one document. |
| **Section** | An ordered template grouping in schema 2 with a slug key, localized label, optional instructions, and optional lock override roles. Sections are structural; their labels are not blocks. |
| **Section status** | A derived review state for a section: `draft`, `in_review`, `approved`, or `changes_requested`. Never stored; not a separate gate. |
| **Sign-off** | A reviewer decision on one block: `approved` or `changes_requested`, with the content digest, reviewer, optional reason, and timestamp. Append-only. |
| **Template** | An immutable, versioned manifest of blocks, sections, instructions, checks, ACL, and workflow. Published with the CLI and pinned by documents. |
| **Template scope** | `deployment` (visible everywhere, `bucket = NULL`) or `bucket` (visible only in that bucket). |
| **Tracked block** | A live block that corresponds to a manifest position (`document_blocks` row). It can have required/optional status, checks, instructions, and a lock. |
| **Untracked block** | A live block the author added that has no manifest position. It has no required status or template checks, but it is part of the digest. |
| **Workflow** | The pinned state machine for review. V1 ships `flowdoc/single-review` version 1 with submit, accept, return, and reopen transitions. Unknown ids/versions fail closed. |
| **Yjs** | The CRDT library that holds live document state. Postgres stores encrypted Yjs snapshots; Hocuspocus transports updates. |
