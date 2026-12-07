# FlowDoc documentation

FlowDoc is a standalone collaboration server, a reusable React editor, and a
stdio MCP server that let people and agents work on the same documents. These
guides take you from a clean checkout to a published template, an embedded
editor, and a production deployment.

If you are new to FlowDoc, stop reading this page and open
[Getting started](getting-started.md). It is a complete copy-paste path: install,
start Postgres, run migrations, open the sandbox, create a document, publish a
template, and embed the editor.

## Start here

| Guide | What it answers |
| --- | --- |
| [Getting started](getting-started.md) | Install, configure, migrate, run, create the first document, publish the first template, embed the editor. |
| [Concepts and architecture](concepts.md) | What a document and a template are; schema 1 vs schema 2; how Yjs, Hocuspocus, and Postgres fit together; digests, acceptance, roles, capabilities, and locks. |
| [Editor guide](editor.md) | Every `CollaborativeEditor` prop and every shipped writing feature, including policy behaviour when a section is read-only or a block is locked. |
| [Template reference](templates.md) | Every manifest field, constraint, and default; checks; workflow; locks; publishing; instantiation; annotated examples. |

## Reference and operations

| Guide | What it answers |
| --- | --- |
| [HTTP API and authentication](http-api.md) | Endpoint map, dev vs JWT auth, buckets and prefixes, documents, comments, history, export/import, translation, assets, templates. Links to the full contract. |
| [MCP guide](mcp.md) | Build and configure the stdio server, actor identity, bucket selection, and tool categories. Links to the generated tool reference. |
| [Operations](operations.md) | Environment variables, migrations, deployment shape, storage and encryption, backups, health, shutdown, and multi-instance status. |
| [Security and encryption](SECURITY.md) | Threat model, JWT verification, key management, asset encryption, and production guardrails. |
| [Troubleshooting](troubleshooting.md) | Common local failures and the shortest safe fix. |
| [Glossary](glossary.md) | The vocabulary used across the API, templates, and editor. |

## Deep dives and source material

| Document | Notes |
| --- | --- |
| [API contract](API.md) | The complete HTTP request/response reference and error semantics. |
| [OpenAPI specification](openapi.json) | Generated contract served at `/openapi.json`; Swagger UI at `/docs`. |
| [MCP tool manifest](mcp-tools.json) | **Generated** from the MCP server's `tools/list`. Do not edit by hand. Served at `/mcp-tools.json` and `/docs/mcp`. |
| [Architecture decision records](adr/README.md) | The durable “why” behind the platform. |
| [Platform strategy](PLATFORM.md) | Roadmap and professional-release criteria. |
| [Translation design](TRANSLATION.md) | Translation architecture, Arabic checklist, and phased plan. |
| [FlowDoc import/export runbook](runbooks/flowdoc-import-export.md) | Backup, restore, quotas, limits, and incident procedures. |
| [Package release runbook](runbooks/release-packages.md) | Publishing `flowdoc`, the server, and the MCP package. |
| [MVP decision log](DECISION_LOG.md) | Chronological narrative behind the ADRs. |
| [Feature specifications](superpowers/specs/) | Implementation-level designs for editor features. |
| [Embedding guide (HTML)](embedding-guide.html) | Single-page embedding walkthrough; the [editor guide](editor.md) is the maintained prop/feature reference. |

## Source of truth

When a guide and the code disagree, the code wins. These are the files the
guides are verified against:

| Area | Source |
| --- | --- |
| Template shape and defaults | [`packages/server/src/templates/types.ts`](../packages/server/src/templates/types.ts), [`validate.ts`](../packages/server/src/templates/validate.ts) |
| YAML authoring rules | [`packages/server/src/templates/authoring.ts`](../packages/server/src/templates/authoring.ts) |
| Template example | [`templates/vendor-policy/1.0.0.yaml`](../templates/vendor-policy/1.0.0.yaml) |
| Checks and digest | [`checks.ts`](../packages/server/src/templates/checks.ts), [`digest.ts`](../packages/server/src/templates/digest.ts) |
| Capabilities and locks | [`policy.ts`](../packages/server/src/templates/policy.ts), [`lock.ts`](../packages/server/src/templates/lock.ts) |
| Editor props and exports | [`packages/react/src/types.ts`](../packages/react/src/types.ts), [`index.ts`](../packages/react/src/index.ts) |
| HTTP routes | [`docs/API.md`](API.md), [`packages/server/src/api.ts`](../packages/server/src/api.ts), [`templates/routes.ts`](../packages/server/src/templates/routes.ts) |
| Environment defaults | [`.env.example`](../.env.example), [`packages/server/src/env.ts`](../packages/server/src/env.ts) |
| Migrations | [`migrations/`](../migrations) |
| MCP tools | [`docs/mcp-tools.json`](mcp-tools.json) (generated) |

## Common tasks

| I want to… | Go to |
| --- | --- |
| Run FlowDoc locally | [Getting started](getting-started.md) |
| Understand the document model | [Concepts](concepts.md) |
| Author a schema-2 template | [Template reference](templates.md) |
| Validate or publish a template | [Publishing and authoring](templates.md#publishing-and-authoring) |
| Create a document from a template | [Instantiation](templates.md#instantiation) |
| Embed the editor in React | [Editor guide](editor.md) |
| Turn on comments, mentions, assets, or anchors | [Editor features](editor.md#features) |
| Call the HTTP API | [HTTP API and authentication](http-api.md) |
| Connect an agent over MCP | [MCP guide](mcp.md) |
| Deploy, back up, or upgrade | [Operations](operations.md) |
| Fix a local failure | [Troubleshooting](troubleshooting.md) |

## Documentation conventions

- Paths are relative to the repository root unless stated otherwise.
- Commands use the root `package.json` scripts. Run them from the repository
  root.
- “Schema 2” means a template with `schema: 2`; “schema 1” means the original
  flat template format.
- Generated files are labelled **generated**. Regenerate them with
  `npm run docs:mcp`; verify with `npm run docs:mcp:check`.
- Feature specifications under `docs/superpowers/` describe designs. This
  documentation set describes the shipped behaviour at the revision it was
  written against.
