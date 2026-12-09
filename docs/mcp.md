# MCP guide

`@lexical-collab/mcp` is a stdio [Model Context Protocol](https://modelcontextprotocol.io/)
server. It is a thin client over the HTTP API: it has **no database or storage
credentials of its own** and performs every read/write through the same routes a
human integration uses.

The generated tool reference is
[`docs/mcp-tools.json`](mcp-tools.json) — **generated from the server's real
`tools/list` response**. Do not hand-edit it. Regenerate and verify with:

```bash
npm run docs:mcp        # rewrite docs/mcp-tools.json
npm run docs:mcp:check  # fail if the committed file is stale
```

The same reference is served at `/docs/mcp` (rendered) and `/mcp-tools.json`
(raw). The manifest currently lists **23 tools**.

## Build and run

```bash
npm run build -w @lexical-collab/mcp
npm run mcp
```

`npm run mcp` starts `packages/mcp/dist/index.js` over stdio. Point an MCP host
at that built entry point:

```json
{
  "mcpServers": {
    "flowdoc": {
      "command": "node",
      "args": ["/absolute/path/to/lexical/packages/mcp/dist/index.js"],
      "env": {
        "COLLAB_API_URL": "http://localhost:3000",
        "COLLAB_API_TOKEN": "",
        "COLLAB_BUCKET": "default"
      }
    }
  }
}
```

Build the React package and server too if your host needs them; the MCP package
only needs the HTTP API to be reachable.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `COLLAB_API_URL` | `http://localhost:3000` | FlowDoc HTTP API origin. |
| `COLLAB_API_TOKEN` | unset | Bearer token. In production this must be a scoped JWT. In dev mode it may be omitted. |
| `COLLAB_BUCKET` | unset | Default bucket for bucket-scoped tools. If unset, the tools use the only visible bucket or require an explicit `bucket` argument. |
| `COLLAB_ACTOR_ID` | unset | Dev-mode actor id sent as `X-Actor-Id`. |
| `COLLAB_ACTOR_NAME` | unset | Dev-mode actor name sent as `X-Actor-Name`. |
| `COLLAB_ACTOR_COLOR` | unset | Dev-mode actor color sent as `X-Actor-Color`. |

`X-Actor-*` headers are ignored when a verified JWT is present. Production must
mint a scoped JWT and set `COLLAB_API_TOKEN`; the actor then comes from the
verified claims.

### Bucket selection

Most tools accept an optional `bucket` argument. Resolution order is:

1. the tool argument,
2. `COLLAB_BUCKET`,
3. the only visible bucket, or
4. a clear error when several buckets are visible.

Call `list_buckets` first when `COLLAB_BUCKET` is unset.

## Tool categories

The generated reference has the full input schema and description for each
tool. The categories are:

### Buckets and documents

| Tool | Purpose |
| --- | --- |
| `list_buckets` | Buckets this token can see. |
| `list_documents` | Bucket-aware listing with `prefix`, `delimiter`, `maxKeys`, and `continuationToken`; groups deeper keys into `commonPrefixes`. |
| `create_document` | Create a document from the default blank tree (`flowdoc/blank-tree`); untemplated documents are no longer creatable. |
| `get_document` | Document metadata and address. |
| `rename_document` | Change the title (owner). |

### Content

| Tool | Purpose |
| --- | --- |
| `read_document` | Read the whole document as Markdown. |
| `replace_document` | Replace the whole document from Markdown. Prefer block-level edits. |
| `list_blocks` | List addressable blocks with stable ids. |
| `read_block` | Read one block as Markdown. |
| `insert_blocks` | Insert Markdown blocks, optionally after a block id. |
| `replace_block` | Replace one block from Markdown. |
| `delete_block` | Delete one block. |

Markdown is CommonMark + GFM (tables, task lists, strikethrough). Block ids are
stable across edits, so prefer block-level operations over whole-document
replacement. Section wrappers are structural and are never returned as blocks.

### Trees and templates

| Tool | Purpose |
| --- | --- |
| `list_templates` | Visible tree-template summaries. |
| `create_tree` | Create a tree from a published template; defaults to `flowdoc/blank-tree@1.0.0`. |

Publishing is an operations action (CLI or the authorized HTTP authoring
route). An agent can inspect tree templates and create trees from them, but
cannot publish a new template version over MCP.

### Translation

| Tool | Purpose |
| --- | --- |
| `list_translations` | Cached snapshots for a document. |
| `get_translation` | One cached snapshot; returns a clear no-translation result when absent. |
| `translate_document` | Create or refresh a translation. |

Translation is a read-only projection; it does not write a second language into
the document.

### Tree review

| Tool | Purpose |
| --- | --- |
| `get_tree_requirements` | The scoped tree projection: state, visible sections, block digests/lock flags, checks, sign-offs, allowed actions, and the latest scoped event. |
| `submit_tree_section` | Submit one section at its current digest. Requires effective write on that section. |
| `accept_tree_section` | Accept a submitted section at its immutable submission digest. Requires review authority; the submitter and last editor cannot self-approve. |
| `return_tree_section` | Return a submitted section with a reason. |
| `reopen_tree_section` | Reopen an accepted section with a reason. |
| `set_tree_block_lock` | Lock or unlock a protected section block. Requires edit to lock; unlock requires `manage_tree` or a role named in the section's `lockOverrideRoles`. |

Agent review rules:

- Always call `get_tree_requirements` before a review action and pass the
  section's current `digest` as `expectedDigest`.
- `accept_tree_section` binds to the latest immutable submission digest. A
  section edited after submission returns `SectionSubmissionStale`; a missing
  digest returns `SectionSubmissionMissing`.
- A section in the wrong lifecycle state returns `SectionStateConflict`.
- The submitter and the last editor cannot accept their own section
  (`SelfApproval`).
- Section-bound tokens see only their section; tree aggregates and events are
  scoped to the sections the caller can read.

## Example agent flow

A safe review loop:

1. `list_buckets` (when `COLLAB_BUCKET` is unset).
2. `list_templates` and `create_tree` (or `list_documents` / `get_document`).
3. `get_tree_requirements` — capture each section's `digest`, block rows, lock
   state, and checks.
4. `read_block` or `read_document` for context.
5. For content work: `replace_block` / `insert_blocks`, then re-read
   `get_tree_requirements`.
6. For review: `submit_tree_section`, then `accept_tree_section` or
   `return_tree_section` as a different authorized reviewer.

Do not use `replace_document` when a block edit will do: whole-document
replacement creates more digest churn and can discard blocks the caller did not
intend to touch.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| `ECONNREFUSED` / “Could not reach” | The API is not running at `COLLAB_API_URL`, or the host cannot reach it. |
| `401` | Missing/invalid `COLLAB_API_TOKEN`; in JWT mode check issuer, audience, scope, and expiry. |
| “multiple buckets are visible; pass bucket” | Set `COLLAB_BUCKET` or pass `bucket` explicitly. |
| `404 NoSuchKey` | The document is outside the token's bucket/prefix or does not exist. |
| `403 SelfApproval` | The token's actor is the submitter or last editor; use a different reviewer. |
| `409 SectionSubmissionStale` | The section changed after submission; re-read requirements and submit again. |
| `409 SectionSubmissionMissing` | The section has no recorded submission digest; submit it again. |
| `409 SectionStateConflict` | The section is not in the state the action requires. |
| `409 BlockNotLockable` | Only a `readonly` block can be locked or unlocked. |

For local setup, see [Getting started](getting-started.md). For API auth, see
[HTTP API and authentication](http-api.md#authentication-modes).
