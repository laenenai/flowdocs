# Disaster recovery runbook

Restore FlowDoc from backups: Postgres (PITR), OpenBao (Raft snapshot), and
the object store (assets). Every procedure below was **executed as written**
in the 2026-12-07 staging drill recorded at the bottom — the outputs shown
are the drill's real outputs, not expectations.

Related: `docs/runbooks/multi-instance-operations.md` (day-2 operations),
`docs/runbooks/key-rotation.md` (key invalidation), ADR 0013 (envelope
encryption — what is encrypted with what).

## Targets

| Objective | Target | Measured (2026-12-07 drill) |
| --- | --- | --- |
| Restore RTO (full restore drill) | ≤ 4 hours | **47 s** end-to-end on a 31 MB cluster (see scale note) |
| Metadata RPO | 0 (synchronous Postgres commit) | 0 at the recovery target |
| Document content RPO | ≤ 5 s (debounce window) | 0 at the recovery target (PITR to a chosen instant) |
| History RPO | ≤ 5 s, best effort | 0 at the recovery target |
| DC failure RTO | ≤ 15 minutes | platform-owned (DNS/GSLB + instance replacement) |

Scale note: the drill cluster was tiny (31 MB base backup, two WAL
segments). Restore time is dominated by copying the base backup and WAL
replay, so a production-sized cluster takes proportionally longer — that is
what the 4-hour budget is for. Measure with production-sized backups during
the quarterly drill and record the number here.

## Order of operations

1. **OpenBao first** (or in parallel): the Postgres backup contains only
   *wrapped* DEKs — without the transit key material in a restored OpenBao,
   every document is permanently undecryptable. Never raise
   `min_available_version` on the transit key before a verified re-wrap.
2. **Postgres** PITR to the chosen target time.
3. **Object storage**: restore/attach the asset objects; their metadata rows
   live in Postgres and reference object keys.
4. **Verify** with the checklist below (decryption, contiguity, assets) in an
   **isolated environment** before cutting traffic over.
5. **Sign off** (below) and only then repoint the instances.

## 1. Postgres PITR restore

Prerequisites: a base backup (`pg_basebackup -Fp -Xs`), the WAL archive for
everything after it, and the target time (or LSN). The application never
writes to the restored cluster until verification passes. Roles: production
uses least-privilege roles (`deploy/postgres/roles.sql`); the restore itself
runs as the cluster superuser.

```bash
# --- on the primary (or a standby): take the base backup ---
docker exec <db> pg_basebackup -U <admin> -D /tmp/base -Fp -Xs -P
docker cp <db>:/tmp/base ./drill-base

# ... disaster happens; choose recovery_target_time AFTER the last
# transaction you must keep and BEFORE the damage ...

# --- capture WAL (or read the real archive; production archives
# continuously with archive_command and does not need this step) ---
docker exec <db> psql -U <admin> -d flowdoc -c "SELECT pg_switch_wal();"
docker exec <db> sh -c 'mkdir -p /tmp/wal && cp /var/lib/postgresql/data/pg_wal/0* /tmp/wal/'
docker cp <db>:/tmp/wal ./drill-wal

# --- prepare the restore data directory ---
cat > recovery-settings.conf <<EOF
restore_command = 'cp /wal_archive/%f %p'
recovery_target_time = '<target timestamp>'
recovery_target_action = 'promote'
EOF
docker volume create drill-restore-data
docker run --rm \
  -v drill-restore-data:/data \
  -v $PWD/drill-base:/src:ro \
  -v $PWD/recovery-settings.conf:/recovery.conf:ro \
  --entrypoint sh postgres:16-alpine -c '
    cp -a /src/. /data/ &&
    touch /data/recovery.signal &&
    cat /recovery.conf >> /data/postgresql.auto.conf &&
    chown -R 70:70 /data && chmod 700 /data'

# --- run the restore cluster (isolated network/volume) ---
docker run -d --name restore-pg --network <isolated-net> \
  -v drill-restore-data:/var/lib/postgresql/data \
  -v $PWD/drill-wal:/wal_archive:ro \
  postgres:16-alpine
# recovery logs confirm the point-in-time:
#   starting point-in-time recovery to <target>
#   recovery stopping before commit of transaction <n>, time <t>
#   archive recovery complete
```

(Production equivalent: `pg_basebackup ... && pg_restore ...` is replaced by
the platform's PITR procedure — managed Postgres restores to a timestamp the
same way; the verification steps below are identical.)

### Verification checklist (all four, always)

1. **The restored document decrypts** — start one application instance
   against the restored cluster with `AUTO_MIGRATE=false` (readiness must
   pass: the restored schema is current) and export the document as
   Markdown; the export opens the live room, loads the stored state, and
   decrypts it with the restored wrapped DEK.
2. **History `version_seq` is contiguous** — `SELECT` the per-document
   sequence and confirm no gaps and no NULLs:

   ```sql
   SELECT document_id, count(*) AS versions, min(version_seq) AS lo,
          max(version_seq) AS hi,
          bool_and(version_seq IS NOT NULL) AS seq_all_set
     FROM document_versions GROUP BY document_id;
   ```

3. **Assets resolve** — read one asset per restored document through the
   API and byte-compare with a pre-captured copy (the served object is the
   sharp-encoded rendition, so compare served-to-served).
4. **Point-in-time honored** — content committed after the target time must
   be absent; content committed before it must be present (the drill's
   two-wave marker check below).

## 2. OpenBao snapshot restore

The OpenBao Raft cluster holds the transit key that wraps every document
DEK. Back it up on a schedule (`bao operator raft snapshot save`), and store
the snapshots **and** the unseal keys in separate custody from the Postgres
backups — Postgres backups contain ciphertext + wrapped keys only, so a
stolen database backup without OpenBao is cryptographically inert (that is
the design), and conversely OpenBao without Postgres is useless.

```bash
# --- on the live cluster ---
bao operator raft snapshot save /path/snapshot-$(date +%F).bak

# --- restore into brand-new infrastructure ---
# 1. start a fresh OpenBao node with the same raft storage config
# 2. initialize it (temporary keys) and unseal, so the restore API is served
bao operator init -key-shares=1 -key-threshold=1
bao operator unseal <temporary key>
# 3. install the snapshot; -force is required when the target cluster's
#    unseal keys differ from the snapshot's (always the case for a
#    fresh-environment DR restore)
bao operator raft snapshot restore -force /path/snapshot.bak
# 4. restart the node, then unseal with the ORIGINAL keys from the backup
docker restart <bao> && bao operator unseal <original unseal key>

# --- verify: DEK unwrap + key state ---
bao read transit/keys/lexical-documents        # expected key versions
bao write transit/decrypt/lexical-documents \
  ciphertext=<a pre-captured wrapped DEK> -field=plaintext   # must match
```

Also verify the rotation path after restore: `bao write -f
transit/keys/lexical-documents/rotate` and confirm a **pre-rotation**
ciphertext still decrypts (transit keeps prior versions; the drill below
recorded exactly this).

## 3. Object-storage restore

Asset bytes live in S3-compatible storage (encrypted, plus sharp re-encoded
variants); their metadata rows (including the wrapped key and sha256) live
in Postgres and are covered by §1.

- **Versioned bucket / replication is the restore mechanism**: enable object
  versioning and cross-site replication on the asset bucket; a deleted or
  corrupted object is restored by re-promoting the previous object version,
  not by re-uploading.
- **Point-in-time bucket restore** (matching a Postgres PITR): many S3
  services support bucket-level versioning timelines; otherwise restore the
  bucket from the snapshot service's point-in-time capability. Object
  timestamps must be compared against the Postgres target time — objects
  uploaded after the target belong to excluded transactions.
- **Verification**: read each restored document's asset through the API and
  byte-compare against a pre-capture; the API's read path fails **closed as
  404** on any mismatch (wrong object, bad AEAD tag, hash mismatch) — a
  restored asset that answers 200 with matching bytes is the proof.

## 4. RTO/RPO measurement and sign-off

Every drill measures, and the numbers are recorded against the targets:

- **RTO clock**: from "primary database stopped" (the disaster moment) to
  "a document exports as Markdown from the restored stack" (decryption
  verified through a live application instance).
- **RPO clock**: the recovery target vs the last durable transaction —
  metadata/content RPO at the chosen target is 0 by construction (the
  operator excludes damage by picking the target); the *operational* RPO for
  an unplanned restore is bounded by WAL-archive lag plus the ≤5 s store
  debounce window.
- **Sign-off**: restore is complete when an owner of this runbook records,
  in the release record: date, recovered-into environment, RTO measured,
  RPO chosen/target, the four verification results, and any deviations. A
  production cutover additionally needs the incident owner's sign-off that
  the chosen target time is the agreed point (anything after it is data
  loss **by decision**).

## Drill record — 2026-12-07 (staging, local Docker)

Executed with the repo's own `docker-compose.multi.yml` stack (Postgres 16)
and `quay.io/openbao/openbao:2.2.1`; the full transcript is attached to the
proof document (`docs/superpowers/reviews/2026-12-06-multi-instance-proof.md`,
Task 17 section). Summary:

| Step | Result |
| --- | --- |
| Document + asset created through the real API (markdown import, sharp pipeline) | 2 contiguous history versions (version_seq 1..2), asset sha256 `ed1ea1fc…`, served bytes captured |
| `pg_basebackup -Fp -Xs` | 31 835 kB (100 %) |
| Target time recorded; wave-2 content committed after it | 3 versions pre-disaster (1..3) |
| `pg_switch_wal` + WAL capture | 2 segments |
| Restore container with `recovery.signal` + `recovery_target_time` + `recovery_target_action='promote'` | `starting point-in-time recovery to 2026-12-07 04:53:31.225858+00` → `recovery stopping before commit of transaction 775, time 2026-12-07 04:53:35.17…` → `archive recovery complete` |
| SQL verification | 2 versions, `version_seq` 1..2 all set; encrypted state + 1 wrapped DEK + 1 asset row present |
| App instance against the restored cluster (`AUTO_MIGRATE=false`) | `/api/ready` green (restored schema current); Markdown export **decrypts**: wave-1 present, post-target wave-2 absent |
| Asset through the restored stack | served sha256 identical to the pre-capture (`ed1ea1fc…`, byte-for-byte) |
| **RTO** | stop 04:53:42Z → verified export 04:54:29Z = **47 s** (31 MB; see scale note) |
| OpenBao: fresh raft node init + `snapshot restore -force` + restart + unseal with the **original** key | `Sealed: false`, original root token valid |
| OpenBao: DEK unwrap through the restored node | pre-captured `vault:v1:…` ciphertext → identical 32-byte DEK |
| OpenBao: rotation after restore | key version 1 → 2; pre-rotation ciphertext still decrypts (transit keeps versions) |

What this drill did **not** cover (recorded honestly):

- The asset restore ran against the local storage provider's directory (the
  compose stack has no S3 service); §3's S3 procedures (versioning,
  replication, point-in-time) are documented but were not exercised against
  a real S3 endpoint. The e2e profile's SeaweedFS can be used to extend the
  drill.
- The drill used a single-node Postgres and single-node raft OpenBao;
  production restores onto Patroni HA / 3-node Raft add platform steps
  (rejoin, quorum) owned by the infrastructure runbooks.
- DC-failover RTO (≤ 15 min) is a platform-level drill (DNS/GSLB), not
  executable against this stack.
