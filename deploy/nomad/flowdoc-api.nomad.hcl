# FlowDoc API — Nomad service job (targets Nomad >= 1.10 with OpenBao as
# the secrets provider; OpenBao speaks the Vault API that Nomad's secrets
# integration is configured against).
#
# Multi-instance deployment contract:
#
#   * No affinity: `count` instances round-robin behind the per-DC ingress;
#     any instance serves any client and a reconnect may land elsewhere.
#     Registered listeners per instance: api (3000), collab (1234),
#     ws_health (1235), all mapped to dynamic host ports by the bridge
#     network block.
#
#   * Health: service checks GET /api/ready (API) and GET /ws/ready
#     (collaboration readiness on its dedicated listener). The
#     collaboration service registration carries BOTH a TCP listener
#     probe and the GET /ws/ready readiness probe (on the ws_health
#     port), so a fenced instance — one whose collaboration readiness
#     is false even though its socket still accepts — is deregistered
#     from discovery and no ingress built on the catalog can admit it.
#     An instance that begins draining fails all checks, the ingress
#     removes it, and only then do its sockets close — the sequence the
#     graceful-shutdown envelope (DRAIN_DELAY_MS 30s +
#     SHUTDOWN_TIMEOUT_MS 80s watchdog) performs inside the 90s
#     kill_timeout below.
#
#   * Rolling deploys: max_parallel = 1 — at most one instance drains at a
#     time; auto_revert stops the fleet on a failed rollout.
#
#   * AUTO_MIGRATE=false in production: migrations NEVER run as a side
#     effect of starting an API instance. Deploy the batch job
#     deploy/nomad/flowdoc-migrate.nomad.hcl FIRST, then this job:
#
#       nomad job run deploy/nomad/flowdoc-migrate.nomad.hcl
#       nomad job run deploy/nomad/flowdoc-api.nomad.hcl
#
#   * Secrets: Nomad 1.10 removed policies-in-jobspec; tasks authenticate
#     with their workload identity. The `vault` block names the OpenBao
#     JWT role bound to this job, and the template stanzas below render
#     OpenBao-issued secrets (database credentials, Redis TLS material,
#     the OpenBao transit token, S3 keys) into the task. The API job reads
#     the RUNTIME database role (DML only — see
#     deploy/postgres/roles.sql); only the migration job holds the
#     migration role.
#
#   * One group per DC: submit this file once per datacenter (or template
#     the datacenters list) so `count` sizes each DC independently.

job "flowdoc-api" {
  type        = "service"
  datacenters = ["dc1"]
  priority    = 60

  group "api" {
    count = 3

    restart {
      attempts = 3
      interval = "10m"
      delay    = "15s"
      mode     = "delay"
    }

    update {
      # One instance at a time: the drain of instance N (readiness off ->
      # 30s -> flush -> close with 1012) must finish before instance N+1
      # starts, so the fleet never loses two instances' capacity at once.
      max_parallel      = 1
      health_check      = "checks"
      min_healthy_time  = "30s"
      healthy_deadline  = "3m"
      progress_deadline = "10m"
      auto_revert       = true
    }

    # Spread across client nodes (and so across racks/hosts); weight the
    # datacentre spread first when the group spans DCs.
    spread {
      attribute = "${node.datacenter}"
      weight    = 100
    }
    spread {
      attribute = "${node.unique.name}"
      weight    = 100
    }

    # A lost Nomad client must not leave a zombie allocation serving
    # traffic: stop and reschedule allocations shortly after disconnect.
    disconnect {
      stop_on_client_after = "90s"
    }

    network {
      mode = "bridge"
      port "api"       { to = 3000 }
      port "collab"    { to = 1234 }
      port "ws_health" { to = 1235 }
    }

    # OpenBao workload-identity role for every task in this group. The
    # role maps to policies that may read:
    #   database/static-creds/flowdoc-runtime   (runtime DB role)
    #   kv/data/flowdoc/redis                   (Redis ACL + Sentinel passwords, TLS CA)
    #   kv/data/flowdoc/postgres                (Postgres cluster CA for verify-full TLS)
    #   kv/data/flowdoc/auth                    (JWT service token for collection routes)
    #   kv/data/flowdoc/openbao                  (transit token)
    #   kv/data/flowdoc/s3                      (object-storage keys)
    vault {
      role        = "flowdoc-api"
      change_mode = "restart"
    }

    service {
      name = "flowdoc-api"
      port = "api"

      check {
        name     = "api-ready"
        type     = "http"
        path     = "/api/ready"
        interval = "5s"
        timeout  = "3s"
      }
    }

    # Registered for ingress discovery. BOTH checks must pass before the
    # service is healthy: the TCP probe proves the collaboration listener
    # is up, and the /ws/ready probe (on the same instance's dedicated
    # ws_health port) proves the instance is ADMITTING collaboration — an
    # instance fenced by the Postgres or Redis health monitors, or one
    # that is draining, keeps answering TCP while refusing every
    # collaboration connection, and must leave the discovery pool.
    service {
      name = "flowdoc-collab"
      port = "collab"

      check {
        name     = "collab-tcp"
        type     = "tcp"
        interval = "10s"
        timeout  = "3s"
      }

      # Readiness on the collaboration service itself: GET /ws/ready on
      # the dedicated health listener. `port` here overrides the service
      # port label — Nomad's check blocks support a different port label
      # for services that listen on several ports (data on `collab`
      # :1234, readiness on `ws_health` :1235).
      check {
        name     = "collab-ws-ready"
        type     = "http"
        port     = "ws_health"
        path     = "/ws/ready"
        interval = "5s"
        timeout  = "3s"
      }
    }

    # WebSocket readiness lives on its own listener/port, so the ingress
    # can pull an instance from the WS pool without touching its API pool
    # (and vice versa while draining).
    service {
      name = "flowdoc-ws-health"
      port = "ws_health"

      check {
        name     = "ws-ready"
        type     = "http"
        path     = "/ws/ready"
        interval = "5s"
        timeout  = "3s"
      }
    }

    task "server" {
      driver = "docker"

      # SIGTERM (not Nomad's default SIGINT) triggers the graceful drain:
      # readiness flips, the ingress has DRAIN_DELAY_MS to remove the
      # instance, pending stores flush, sockets close with 1012 — all
      # inside the watchdog bound. kill_timeout fires SIGKILL only if the
      # process misbehaves.
      kill_signal  = "SIGTERM"
      kill_timeout = "90s"

      config {
        # Pin the image digest from your registry; build once, promote the
        # same digest through staging and production.
        image = "registry.example.com/flowdoc/server:REPLACE_WITH_TAG"
        ports = ["api", "collab", "ws_health"]
      }

      resources {
        # Baseline from the multi-instance design: 4 vCPU / 8 GB per
        # instance; re-size after the first load run.
        cpu    = 4000
        memory = 8192
      }

      env {
        NODE_ENV = "production"

        # Production contract (refused by the app otherwise):
        AUTH_MODE                = "jwt"
        AUTO_MIGRATE             = "false"
        ALLOW_PENDING_MIGRATIONS = "false"
        ENCRYPTION_PROVIDER      = "openbao"
        STORAGE_PROVIDER         = "s3"

        # Instance identity: allocation-unique id + the client's DC.
        INSTANCE_DC = "${node.datacenter}"

        # Explicit CORS origin is mandatory in production.
        CORS_ORIGIN = "https://app.example.com"

        # JWT verification material (public config; keys stay in OpenBao).
        AUTH_ISSUER     = "https://sso.example.com"
        AUTH_AUDIENCE   = "flowdoc"
        AUTH_JWKS_URL   = "https://sso.example.com/.well-known/jwks.json"

        # Graceful-shutdown envelope: must stay below kill_timeout (90s).
        DRAIN_DELAY_MS      = "30000"
        SHUTDOWN_TIMEOUT_MS = "80000"

        # Connection budget (see deploy/postgres/roles.sql: pool budget
        # against the cluster's max_connections).
        DB_POOL_MAX        = "20"
        MAX_WS_CONNECTIONS = "2000"
      }

      # OpenBao-issued secrets rendered as environment variables. Paths
      # assume the kv/ mount is version 2 and database/ is the OpenBao
      # database engine with static roles rotating the Postgres passwords
      # (deploy/postgres/roles.sql).
      #
      # Postgres connections are TLS-only (roles.sql pins the pg_hba
      # gate) AND server-authenticated: the cluster CA is rendered to
      # /secrets/postgres-ca.pem (template below) and the DSN demands
      # libpq's strictest mode — sslmode=verify-full verifies the server
      # certificate AND its hostname, so a misrouted or impostor
      # endpoint fails the connection instead of silently downgrading to
      # encryption-only. (A bare sslmode=require under the pinned driver
      # means verify-full anyway; uselibpqcompat=true pins libpq
      # semantics, where `require` would encrypt WITHOUT verification —
      # the shipped config never relies on that form.)
      #
      # Redis: REDIS_PASSWORD authenticates the data nodes (OpenBao-rotated,
      # matching deploy/redis/acl.txt) for both direct and Sentinel
      # deployments and overrides any password embedded in REDIS_URL;
      # REDIS_SENTINEL_PASSWORD authenticates the Sentinel processes
      # themselves when they require it.
      #
      # Auth: AUTH_MODE=jwt requires either a service token (collection
      # create/list routes) or AUTH_DISABLE_COLLECTION_ROUTES=true. The
      # API job ships the service token, rendered from OpenBao; jobs that
      # must not expose collection routes at all may delete this line and
      # set AUTH_DISABLE_COLLECTION_ROUTES=true instead — env.ts rejects
      # any jwt-mode configuration with neither (proved by
      # packages/server/src/nomad-production-config.test.ts).
      template {
        data = <<EOT
DATABASE_URL=postgres://{{ with secret "database/static-creds/flowdoc-runtime" }}{{ .Data.username }}:{{ .Data.password }}{{ end }}@postgres.flowdoc.internal:5432/flowdoc?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/secrets/postgres-ca.pem
INSTANCE_ID={{ env "NOMAD_ALLOC_ID" }}
AUTH_SERVICE_TOKEN={{ with secret "kv/data/flowdoc/auth" }}{{ .Data.data.service_token }}{{ end }}
REDIS_SENTINELS=sentinel-1.flowdoc.internal:26379,sentinel-2.flowdoc.internal:26379,sentinel-3.flowdoc.internal:26379
REDIS_NAME=flowdoc
REDIS_PASSWORD={{ with secret "kv/data/flowdoc/redis" }}{{ .Data.data.password }}{{ end }}
REDIS_SENTINEL_PASSWORD={{ with secret "kv/data/flowdoc/redis" }}{{ .Data.data.sentinel_password }}{{ end }}
REDIS_TLS_CA_FILE=/secrets/redis-ca.pem
OPENBAO_ADDR=https://openbao.flowdoc.internal:8200
OPENBAO_TOKEN={{ with secret "kv/data/flowdoc/openbao" }}{{ .Data.data.token }}{{ end }}
S3_ENDPOINT={{ with secret "kv/data/flowdoc/s3" }}{{ .Data.data.endpoint }}{{ end }}
S3_BUCKET={{ with secret "kv/data/flowdoc/s3" }}{{ .Data.data.bucket }}{{ end }}
S3_ACCESS_KEY_ID={{ with secret "kv/data/flowdoc/s3" }}{{ .Data.data.access_key_id }}{{ end }}
S3_SECRET_ACCESS_KEY={{ with secret "kv/data/flowdoc/s3" }}{{ .Data.data.secret_access_key }}{{ end }}
EOT
        destination = "secrets/env"
        env         = true
        change_mode = "restart"
        perms       = "0600"
      }

      # Redis TLS material (fail closed: with REDIS_TLS_CA_FILE set above,
      # the app refuses to talk plaintext to the data nodes).
      template {
        data = <<EOT
{{ with secret "kv/data/flowdoc/redis" }}{{ .Data.data.ca_pem }}{{ end }}
EOT
        destination = "secrets/redis-ca.pem"
        change_mode = "restart"
        perms       = "0600"
      }

      # Postgres cluster CA for sslmode=verify-full server authentication.
      # Stored under kv/data/flowdoc/postgres (ca_pem); rotating the CA
      # restarts the task, and the DSN above fails closed against any
      # endpoint whose certificate this CA does not sign.
      template {
        data = <<EOT
{{ with secret "kv/data/flowdoc/postgres" }}{{ .Data.data.ca_pem }}{{ end }}
EOT
        destination = "secrets/postgres-ca.pem"
        change_mode = "restart"
        perms       = "0600"
      }
    }
  }
}
