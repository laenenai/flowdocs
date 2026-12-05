# Yjs 14 migration readiness

**Status:** Deferred. See [ADR 0022](adr/0022-defer-yjs-14-migration.md).
**Baseline:** Yjs 13.6.33, `@lexical/yjs` 0.54.0, Hocuspocus 4.9.0.
**Target:** Yjs 14 (`@y/y`) with `@lexical/y` and a supported collaboration
backend.

This is the checklist for reopening the migration. It is deliberately a
single cutover, not a hybrid Yjs 13/14 document split.

## Revisit triggers

All four must be true before scheduling the migration:

- [ ] **Backend:** Hocuspocus supports `@y/y`, or we have chosen and tested a
      relay built on Lexical's reference implementation, or YHub's commercial
      license and storage/auth integration are approved.
- [ ] **Binding:** `@lexical/y` is no longer experimental and its stored
      layout is stable enough to commit to.
- [ ] **Data path:** a rehearsed conversion exists from the `@lexical/yjs`
      layout to the `@lexical/y` layout, including history, comments, images,
      host anchors, and block IDs.
- [ ] **Licensing:** every new dependency is acceptable for a closed product;
      no AGPL dependency is introduced without a commercial license or an
      explicit open-source decision.

## Preparation before migration

- [ ] Centralize `Y.Doc` creation and Lexical binding behind one client and
      one server adapter, so the binding can be swapped in one place.
- [ ] Record the collaboration engine and document layout on each document
      (for example `yjs13-lexical-yjs`), so mixed fleets and rollback are
      observable.
- [ ] Keep FlowDoc `archive` export/import working as the fidelity migration
      input. It must preserve block IDs, custom nodes, comments, and images.
- [ ] Add a migration rehearsal script that runs on a database and object-store
      copy.
- [ ] Track the upstream releases: Hocuspocus, `@lexical/y`, `@y/y`,
      `@y/protocols`, and the chosen backend.
- [ ] Write the rollback runbook before the cutover.

## Migration rehearsal

- [ ] Export a representative corpus: plain text, tables, lists, links, images
      with all variants, host anchors, comments, translations, and history.
- [ ] Convert each document to the Yjs 14 layout with `@lexical/y` server
      helpers (`seedYState` / `migrateYState` where applicable).
- [ ] Verify block IDs, `$` node state, comment marks and threads, image
      anchors, and host anchor refs survive.
- [ ] Verify history snapshots are readable or intentionally converted.
- [ ] Verify two-client editing, reconnect, offline/replay behavior, and
      awareness.
- [ ] Verify encryption at rest, bucket/prefix scope, roles, audit, and
      close-on-move still work with the new backend.
- [ ] Measure load time and memory on the largest documents.

## Cutover

- [ ] Put the platform into maintenance or a write freeze.
- [ ] Drain live connections and flush pending history.
- [ ] Export and convert every document and its history.
- [ ] Load the converted state into the new backend and run parity checks.
- [ ] Switch clients and the server together; old clients must not write to
      the old layout.
- [ ] Keep the Yjs 13 snapshot read-only until the rollback window closes.
- [ ] Remove the old backend and migration code only after the rollback window.

## Acceptance

- [ ] Every document opens with its content, block IDs, comments, anchors,
      images, and history intact.
- [ ] Two-browser E2E passes on the new backend.
- [ ] Bucket/prefix isolation, roles, audit, and encryption tests pass.
- [ ] No document is readable by an old client after cutover.
- [ ] Rollback restores the Yjs 13 service and data exactly.

## References

- [ADR 0022](adr/0022-defer-yjs-14-migration.md)
- [ADR 0004](adr/0004-hocuspocus-and-agent-writes.md)
- [ADR 0017](adr/0017-flowdoc-import-export.md)
- `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`
