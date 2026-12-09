# VM deployment — FlowDoc multi-instance (Phase 1)

How to run the multi-instance FlowDoc release on three VMs behind an
on-prem load balancer. This is the Phase 1 layout from the multi-instance
design: Nomad comes in Phase 2 (see `deploy/nomad/`), but the application
contract — no affinity, Redis fan-out, Postgres as the authority, graceful
drain — is identical in both.

Artifacts in this directory:

| File | Purpose |
| --- | --- |
| `deploy/haproxy/haproxy.cfg` | The ingress: no affinity, health checks on `/api/ready` and `/ws/ready`, TLS termination |
| `deploy/redis/acl.txt` | The Redis ACL for the application (pub/sub only, no keyspace or admin commands) |
| `deploy/postgres/roles.sql` | Least-privilege Postgres roles: `flowdoc_runtime` (DML only) and `flowdoc_migrate` (DDL) |
| `deploy/nomad/` | Phase 2 Nomad jobs (API service + migration batch) |
| `deploy/validate.sh` | Validates the compose files, the image build, the ingress rules, and (when `nomad` is installed) the job files |

## Three-VM layout

Example addresses (replace with the real ones; `haproxy.cfg` uses the
same addresses):

| VM | Address | Runs |
| --- | --- | --- |
| `vm-1` | `10.20.30.11` | FlowDoc instance, HAProxy ingress (primary) |
| `vm-2` | `10.20.30.12` | FlowDoc instance, HAProxy ingress (secondary) |
| `vm-3` | `10.20.30.13` | FlowDoc instance, HAProxy ingress (tertiary) |

Each instance listens on three fixed ports inside the container/host
firewall:

| Port | Listener | Health | Probe |
| --- | --- | --- | --- |
| `3000` | REST API (`/api/...`) | `/api/ready` | readiness (Postgres + migrations + not draining; Redis NOT required) |
| `1234` | collaboration WebSocket | — | data plane; never HTTP-probed |
| `1235` | WS health listener | `/ws/ready` | readiness (Postgres + Redis heartbeat fence + not draining) |

The ingress probes each pool separately, so an instance can drop out of
the WebSocket pool (for example during a drain or a Redis outage) while
its API pool keeps serving read-only traffic.

Shared infrastructure (per the design; sizing and quorum are tracked in
the runbooks): Postgres primary + synchronous standby + witness (Patroni
or vendor equivalent), Redis/Valkey primary + replica + three Sentinels,
OpenBao (transit, HA Raft), S3-compatible replicated object storage.

## Instance runtime configuration

Production contract — the application refuses to boot otherwise:

```bash
NODE_ENV=production
AUTO_MIGRATE=false               # migrations are an explicit deploy step
ALLOW_PENDING_MIGRATIONS=false
ENCRYPTION_PROVIDER=openbao      # local keys are refused in production
STORAGE_PROVIDER=s3              # local assets are refused in production
API_BIND_HOST=0.0.0.0            # loopback is the process default
COLLAB_BIND_HOST=0.0.0.0
# The server always verifies JWTs: issuer + audience plus exactly one of
# AUTH_JWKS_URL / AUTH_PUBLIC_KEY_FILE. AUTH_MODE and AUTH_SERVICE_TOKEN are
# refused at boot.
AUTH_ISSUER=https://sso.example.com
AUTH_AUDIENCE=flowdoc
AUTH_JWKS_URL=https://sso.example.com/.well-known/jwks.json
```

Multi-instance configuration:

```bash
INSTANCE_ID=vm-1                 # unique per instance (or rely on hostname)
INSTANCE_DC=dc1
REDIS_SENTINELS=sentinel-1:26379,sentinel-2:26379,sentinel-3:26379
REDIS_NAME=flowdoc               # required with REDIS_SENTINELS
REDIS_PASSWORD=<data-node password from OpenBao>   # both connection modes;
                                   # overrides any password inside REDIS_URL
REDIS_SENTINEL_PASSWORD=<sentinel password>       # only if the Sentinels
                                   # themselves require authentication
REDIS_TLS_CA_FILE=/etc/flowdoc/redis-ca.pem
# TLS is mandatory for the database roles (see "Postgres roles"), and the
# production form is server-authenticated TLS: the Postgres cluster CA is
# rendered from OpenBao (kv/data/flowdoc/postgres, field ca_pem — the same
# secret the Nomad job templates) to /etc/flowdoc/postgres-ca.pem, and the
# connection URL demands libpq's strictest mode: verify-full verifies the
# server certificate AND its hostname, so a misrouted or impostor endpoint
# fails the connection instead of silently downgrading.
# uselibpqcompat=true pins libpq DSN semantics for the pinned driver
# (pg 8.23.1 / pg-connection-string 2.14).
# NOT FOR PRODUCTION: `sslmode=require` under uselibpqcompat=true only
# encrypts — it does not verify the server — and must never be shipped
# outside a disposable lab cluster.
DATABASE_URL='postgres://flowdoc_runtime:<password>@postgres-primary:5432/flowdoc?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/etc/flowdoc/postgres-ca.pem'
# Collection create/list requires a service-admin JWT, minted with
# `mise run token -- --service --admin`; there is no static service token.
# Or set AUTH_DISABLE_COLLECTION_ROUTES=true.
DB_POOL_MAX=20                   # keep 3 * DB_POOL_MAX well under max_connections
MAX_WS_CONNECTIONS=2000
DRAIN_DELAY_MS=30000             # ingress removal window after readiness flips
SHUTDOWN_TIMEOUT_MS=80000        # hard watchdog; must stay below the stop timeout
```

`DRAIN_DELAY_MS` must be lower than `SHUTDOWN_TIMEOUT_MS`, and the whole
envelope must stay inside the process stop timeout the platform enforces
(90s below — the same arithmetic the Nomad job uses).

Credentials come from OpenBao, never from disk images: the runtime
database password is the `flowdoc_runtime` role's password rotated by the
OpenBao database engine, and the transit token is issued per host.

## Postgres roles

Apply `deploy/postgres/roles.sql` once per cluster (idempotent):

```bash
psql -h postgres-primary -U admin -d flowdoc -f deploy/postgres/roles.sql
```

Bootstrap order for a fresh database:

```sql
CREATE DATABASE flowdoc;                        -- plain create
\i deploy/postgres/roles.sql                    -- roles, grants, TLS floor
ALTER DATABASE flowdoc OWNER TO flowdoc_migrate; -- migration role owns the schema
```

then run the migrations **as `flowdoc_migrate`** (below), then re-run
`roles.sql` (required: the migration bookkeeping table now exists, and
the file re-pins it read-only), then start the instances as
`flowdoc_runtime`. The runtime role has DML only — it cannot create or
alter tables — and both roles require TLS: `pg_hba.conf` must hold the
`hostssl`/`hostnossl ... reject` lines documented in the file, and the
file pins the cluster-wide protocol floor
(`ALTER SYSTEM SET ssl_min_protocol_version = 'TLSv1.2'` — the parameter
is SIGHUP-context, so a per-role `ALTER ROLE ... SET` cannot set it).
Every connection URL must therefore ask for TLS, and the production form
is `?uselibpqcompat=true&sslmode=verify-full&sslrootcert=...` with the
cluster CA rendered from OpenBao — server-authenticated TLS. A URL with
only `sslmode=require` encrypts without verifying the server and is
acceptable exclusively on disposable lab clusters, never in production.

## Redis ACL

Mount `deploy/redis/acl.txt` read-only on every Redis/Valkey data node
and point `aclfile` at it:

```bash
docker run -d --name redis \
  -v $PWD/deploy/redis/acl.txt:/etc/redis/users.acl:ro \
  redis:7-alpine redis-server --aclfile /etc/redis/users.acl
```

The application connects to Redis with `REDIS_PASSWORD` (a bare-password
AUTH, so the grants live on the ACL's `default` user — no named user is
defined) and can only `ping`, `quit`, `subscribe`, `psubscribe`,
`publish`, and `pubsub`, restricted to the `hocuspocus:*` /
`hocuspocus#*` namespaces. No keyspace or admin commands — Redis is the
transport, never the source of truth. Provision the data-node password
from OpenBao into `REDIS_PASSWORD` (it works for both direct and Sentinel
deployments and overrides any password embedded in `REDIS_URL`); if the
Sentinels themselves require authentication, set
`REDIS_SENTINEL_PASSWORD` too. Connections without the correct password
are rejected.

## First cutover: stop-the-world

**Rule: v1 and v2 instances never serve together.** The v1 image does not
know about the multi-instance schema and the Redis fan-out semantics; a
mixed v1/v2 window can regress document state and split live rooms. The
first cutover therefore drains *all* v1 instances before any v2 instance
accepts traffic. This is the only stop-the-world deploy; every later
release rolls one instance at a time.

Runbook:

1. **Announce the window.** Existing clients reconnect with code 1012
   and resume from their local Yjs state; edits are recovered by clients
   that reconnect.
2. **Drain every v1 instance**: `SIGTERM` each process (or
   `docker stop -t 90`, `systemctl stop flowdoc` with
   `TimeoutStopSec=95`). Readiness flips off, the ingress removes the
   instance, pending stores flush, sockets close with 1012.
3. **Verify the fleet is dark**: `curl` each instance's `/api/ready` —
   every one must answer 503 or refuse the connection, and the HAProxy
   backends must show zero UP servers.
4. **Back up Postgres** (`pg_basebackup`/snapshot) — the rollback point.
5. **Run the migration once, as the migration role:**

   ```bash
   docker run --rm \
     -v /etc/flowdoc/postgres-ca.pem:/etc/flowdoc/postgres-ca.pem:ro \
     -e DATABASE_URL='postgres://flowdoc_migrate:<password>@postgres-primary:5432/flowdoc?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/etc/flowdoc/postgres-ca.pem' \
     registry.example.com/flowdoc/server:<v2-tag> \
     node packages/server/dist/migrate-cli.js up
   ```

   (From a checkout, `npm run db:migrate` with the same `DATABASE_URL` is
   equivalent.) The runner holds a Postgres advisory lock, so a double
   invocation never interleaves.
6. **Verify**: `node packages/server/dist/migrate-cli.js status` reports
   no pending migrations.
7. **Start v2 on all three VMs.** Instances apply no migrations
   themselves (`AUTO_MIGRATE=false`); `/api/ready` fails any instance
   started against a not-yet-migrated database.
8. **If step 7 fails before any traffic**: stop v2, restore the backup,
   restart v1 — v1 is still the last version that served.

## Rolling deploys (second release onwards)

1. `docker pull registry.example.com/flowdoc/server:<new-tag>`
2. On one VM at a time: stop the old container, start the new one.
3. The stopped instance drains: readiness 503 → HAProxy removes it within
   its check interval → ~30s later pending stores flush and remaining
   sockets close with 1012. The client reconnects (anywhere — no
   affinity) and resyncs from the new instance plus Postgres.
4. Wait for `/api/ready` and `/ws/ready` on the new instance before
   moving to the next VM. Never drain two VMs at once.

`docker stop -t 90` (or `TimeoutStopSec=95` under systemd) bounds the
whole envelope: 30s drain + 80s watchdog, SIGKILL only after that.

## Ingress (HAProxy)

Install `deploy/haproxy/haproxy.cfg`:

```bash
mkdir -p /etc/haproxy/certs
# leaf + intermediates + private key, concatenated, mode 0600:
cat certs/leaf.pem certs/intermediate.pem certs/leaf.key > /etc/haproxy/certs/flowdoc.pem
install -m 0644 deploy/haproxy/haproxy.cfg /etc/haproxy/haproxy.cfg
haproxy -c -f /etc/haproxy/haproxy.cfg && systemctl reload haproxy
```

What the config guarantees:

- **No affinity.** `balance roundrobin` on both backends; there is no
  affinity table and no injected client header. Any instance may get any
  request; WebSockets last only as long as their single TCP connection.
- **Separate probes per pool**: API backends answer `GET /api/ready`;
  WebSocket backends are probed with `GET /ws/ready` on each instance's
  dedicated health port (`1235`) while data flows to `1234`.
- **TLS termination** on :443 (API) and :444 (WSS) with the on-prem
  chain; :80 redirects.
- **`/metrics` is not publicly exposed**: the API frontend answers 403
  for it, and it normalizes the request target first and rejects any
  path built from `.`/`..` segments, so encoded or dot-segment variants
  cannot reach the handler (verified against a live HAProxy). Metrics are
  scraped on the private network directly from the instances; keep the
  firewall rule below as the second layer.

Replace the three `10.20.30.x` server lines with the real VM addresses
(or generate them from Consul in Phase 2).

## Firewall

```
# The ingress (HAProxy hosts) reaches all three listener ports: 3000 for
# the API pool, 1234 for the WebSocket pool, and 1235 because the
# flowdoc_collab backend probes GET /ws/ready there — if the firewall
# blocks 1235 from the ingress, every collab backend goes DOWN and the
# WS pool drains to zero.
ingress/HAProxy hosts (443/444) -> VMs 3000 1234 1235
VMs                        -> postgres-primary/standby 5432 (TLS)
VMs                        -> redis-primary/replica 6379, sentinels 26379 (TLS)
VMs                        -> openbao 8200 (TLS)
VMs                        -> object-storage 443
monitoring network only    -> VMs 3000 (/metrics), 1235 (/ws/ready)
all other inbound          -> drop
```

Never publish 3000, 1234, or 1235 beyond the ingress/monitoring networks:
the ingress configuration is the only thing that must reach them, and it
denies `/metrics` from the public side.

## Validation

From a checkout:

```bash
bash deploy/validate.sh
```

It validates both compose files, builds the image, asserts the ingress
config has no affinity directives and probes both health paths, and —
when a `nomad` binary is available — validates both Nomad job files.
