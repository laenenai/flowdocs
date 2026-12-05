# ADR 0020: Single-region deployment with document affinity

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** ADR 0004, ADR 0013, ADR 0019

## Context

The server is single-process in three places: Hocuspocus owns the live Y.Doc,
`HistoryRecorder` keeps in-process timers, and the DEK cache is per process.
Running several instances without addressing those would duplicate history,
split live rooms, and serve stale keys.

The product needs multiple instances in one region, but not multi-region or
per-customer isolation yet.

## Decision

Start with **document affinity**: route each document id consistently to one
instance at the ingress, with shared Postgres, S3, and OpenBao. API and SSE
requests can go anywhere; only WebSocket rooms need affinity. Keep the
single-writer assumption for Hocuspocus persistence, history, and the per-doc
agent lock.

If any-instance rooms become a requirement, add the Hocuspocus Redis extension
for Yjs and awareness fan-out, plus a Postgres advisory lock or leader per
document for persistence and history. Redis pub/sub is transport, not the
source of truth.

Defer NATS. It is a strong future event/job plane and multi-region leaf-node
option, but there is no official Hocuspocus extension and a custom Yjs provider
is bespoke work.

## Consequences

- Multiple API instances are possible without new infrastructure.
- Deploys must drain WebSocket connections, flush history, and accept a
  reconnect wave.
- Redis and NATS are not required for the first multi-instance release.
- Cross-instance DEK-cache invalidation and job leadership remain follow-ups.
- Multi-region and per-customer deployments are separate projects with their
  own data-residency decisions.

## References

- `docs/DECISION_LOG.md` D8
- Design discussion, 2026-12-05
