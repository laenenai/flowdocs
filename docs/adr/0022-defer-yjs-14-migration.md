# ADR 0022: Defer the Yjs 14 migration

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** ADR 0004, ADR 0017, ADR 0019, ADR 0020

## Context

Yjs 14 is available only as a release candidate under the new `@y/y` package.
`@lexical/y@0.54.0` pins `@y/y@14.0.0-rc.29`, and Yjs 14 is not a drop-in
upgrade for this platform:

- Hocuspocus 4.9.0 peers on `yjs@^13.6.8` and `y-protocols@^1.0.6`. Its
  `Document` extends `Doc` from `yjs`; it has no `@y/y` support.
- `@lexical/y` is experimental and writes a different document layout from
  `@lexical/yjs`. Existing documents and history must be reseeded, not merely
  reopened.
- The published `@y/websocket-server` 0.1.5 depends on the older
  `yjs@14.0.0-*` prereleases, not `@y/y`, and keeps rooms in a plain `Doc`
  with Yjs format cleanup on. Lexical's server documentation says it does not
  fit `@lexical/y`.
- `@y/hub` (YHub) is native `@y/y`, but it is beta, licensed
  `AGPL-3.0 OR PROPRIETARY`, and brings its own Redis/Postgres/S3 storage and
  auth model. Running it would bypass our document schema, bucket scope,
  encryption, history, and audit unless we integrate them.
- Servers built on `yrs` need `yrs >= 0.28` for Yjs 14's 53-bit client ids.
  `y-sweet` 0.9.1 uses `yrs` 0.19.1.

A migration now would therefore require a Hocuspocus fork or a relay rewrite,
a document and history layout migration, and an AGPL/commercial licensing
decision before the Yjs 14 binding itself is stable.

## Decision

Stay on **Yjs 13.6.33**, **`@lexical/yjs` 0.54.0**, and **Hocuspocus 4.9.0**
for the current platform. Do not migrate to Yjs 14 or adopt YHub as part of
the current roadmap.

Revisit the decision when all of the following are true:

- Hocuspocus, or a backend we can legally and operationally use, supports
  `@y/y`; or we deliberately build a relay on Lexical's reference
  implementation.
- `@lexical/y` is no longer experimental and its stored layout is stable.
- We can migrate documents and history in one planned project with a
  rehearsal and a rollback.
- The licensing path is acceptable for a closed product.

## Consequences

- The platform keeps the supported, stable collaboration stack and does not
  put a release candidate or an experimental binding into production.
- FlowDoc and other document features proceed without waiting on Yjs 14.
  FlowDoc stores Lexical JSON and Yjs 13 state.
- Yjs 14 features are unavailable until the migration.
- The eventual migration remains a deliberate project. Keep it cheap:
  centralize document creation and binding, record a document format/engine
  version, keep Yjs state exportable as Lexical JSON, and do not run a hybrid
  Yjs 13/14 document split.
- The revisit triggers and preparation work are tracked in
  `docs/YJS14_MIGRATION.md`.

## References

- `docs/YJS14_MIGRATION.md`
- `docs/DECISION_LOG.md` D3
- `docs/adr/0004-hocuspocus-and-agent-writes.md`
- `@lexical/y@0.54.0` peer dependency: `@y/y@14.0.0-rc.29`
- `@hocuspocus/server@4.9.0` peer dependencies: `yjs@^13.6.8`,
  `y-protocols@^1.0.6`
- `@y/hub@0.11.0` license: `AGPL-3.0 OR PROPRIETARY`
- `y-sweet@0.9.1` / `yrs` 0.19.1
