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
(raw). The manifest currently lists **28 tools**.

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
| `create_document` | Create an untemplated document. |
| `create_document_from_template` | Create a document from a published template id/version and optional locale. |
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

### Templates

| Tool | Purpose |
| --- | --- |
| `list_templates` | Visible template summaries. |
| `get_template` | Full manifest for one id/version. |

Publishing is an operations action (CLI or the authorized HTTP authoring
route). An agent can inspect templates and create
documents from them, but cannot publish a new template version over MCP.

### Translation

| Tool | Purpose |
| --- | --- |
| `list_translations` | Cached snapshots for a document. |
| `get_translation` | One cached snapshot; fails when no cache exists. |
| `translate_document` | Create or refresh a translation. |

Translation is a read-only projection; it does not write a second language into
the document.

### Review and requirements

| Tool | Purpose |
| --- | --- |
| `get_requirements` | The reviewer projection: status, manifest digest, sections, blocks, checks, comments, workflow, allowed actions. |
| `approve_block` | Record `approved` or `changes_requested` for one block at its current digest. Requires review authority and a submitted document; the author cannot approve their own document. |
| `submit_document` | Submit with the expected manifest digest. Requires all required blocks, passing blocking checks, and no open blocking comment. |
| `accept_document` | Accept with the expected manifest digest. Requires every required block approved at the current digest. |
| `return_document` | Return with a reason. |
| `reopen_document` | Reopen an accepted document with a reason. |
| `set_comment_blocking` | Mark or clear a comment thread as blocking (requires `review`). |
| `set_block_lock` | Lock or unlock a `readonly` block. Requires section edit plus owner/override authority. |

Agent review rules:

- Always call `get_requirements` before a review action and pass its
  `manifestDigest` as `expectedManifestDigest`.
- A stale digest returns a conflict (`BlockChanged` / `DocumentChanged`); re-read
  and retry instead of forcing the write.
- The author cannot approve or accept their own document.
- A blocking comment gates submission and acceptance. Clearing it does not
  restore an earlier acceptance; the document must be resubmitted and accepted
  again.
- A locked block must be unlocked through `set_block_lock` before content tools
  can change it. Lock/unlock events are audited.

### Import and export

| Tool | Purpose |
| --- | --- |
| `export_flowdoc` | Export a `.flowdoc` archive or content profile. |
| `import_flowdoc` | Import a `.flowdoc` archive into a bucket. |

Import always creates a new document (`mode=new`). Exported archives are
plaintext ZIPs; handle them as sensitive documents. See
[API — Export and import](http-api.md#export-and-import-flowdoc).

## Example agent flow

A safe review loop:

1. `list_buckets` (when `COLLAB_BUCKET` is unset).
2. `list_documents` / `get_document`.
3. `get_requirements` — capture `manifestDigest` and the block rows.
4. `read_block` or `read_document` for context.
5. For content work: `replace_block` / `insert_blocks`, then re-read
   `get_requirements`.
6. For review: `approve_block` for each required block at the current digest,
   then `submit_document` or `accept_document` with the current
   `manifestDigest`.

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
| `403 SelfApproval` | The token's actor is the document author; use a different reviewer. |
| `409 BlockChanged` / `DocumentChanged` | The document changed after `get_requirements`; re-read and retry. |
| `409 BlockLocked` | Unlock the block with `set_block_lock` first. |

For local setup, see [Getting started](getting-started.md). For API auth, see
[HTTP API and authentication](http-api.md#authentication-modes).
