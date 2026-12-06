# FlowDoc schema migration — Nomad batch job.
#
# Production never auto-migrates (AUTO_MIGRATE=false on every API
# instance): this job is the explicit migration step, and the deploy
# procedure runs it to completion BEFORE the API job:
#
#   nomad job run deploy/nomad/flowdoc-migrate.nomad.hcl
#   nomad job run deploy/nomad/flowdoc-api.nomad.hcl
#
# The API instances' /api/ready reports pending migrations, so an API
# rollout that skipped this job fails its health checks and auto-reverts.
#
# Credentials: the migration role ONLY here (see
# deploy/postgres/roles.sql) — DDL owner of the application schema. The
# serving fleet uses flowdoc_runtime, which cannot create or alter tables,
# so a compromised instance cannot change the schema.
#
# Concurrency: the migration runner serializes itself with a session
# advisory lock inside Postgres; only one migration job can apply at a
# time, so a double submission is safe (the second waits/fails, it never
# interleaves).
#
# First cutover rule (deploy/vm/README.md): the initial v1 -> v2 cutover is
# stop-the-world — drain ALL old instances, run this job, then start v2.
# From the second deploy onwards, rolling updates apply.

job "flowdoc-migrate" {
  type        = "batch"
  datacenters = ["dc1"]
  priority    = 80

  group "migrate" {
    task "migrate" {
      driver = "docker"

      # Backfills (0007 rewrites document_versions bookkeeping) can be
      # long; bound it so a wedged migration cannot hold the deploy
      # forever. Migrations are expand/contract only.
      kill_timeout = "10m"

      restart {
        attempts = 0
        mode     = "fail"
      }

      config {
        # MUST be the same image digest as the flowdoc-api deploy: the
        # migrations directory inside the image is the schema source of
        # truth for that release.
        image   = "registry.example.com/flowdoc/server:REPLACE_WITH_TAG"
        command = "node"
        args    = ["packages/server/dist/migrate-cli.js", "up"]
      }

      resources {
        cpu    = 2000
        memory = 1024
      }

      env {
        NODE_ENV = "production"
      }

      # OpenBao workload-identity role: only the migration database
      # credential path is granted here — the job holds no API secrets.
      vault {
        role        = "flowdoc-migrate"
        change_mode = "noop"
      }

      # TLS-only Postgres (roles.sql pg_hba gate). Under the pinned
      # driver (pg 8.23.1 / pg-connection-string 2.14) a bare
      # sslmode=require means verify-full, which needs the cluster CA —
      # see the API job for the semantics and the verify-full+CA
      # hardening follow-up. uselibpqcompat=true gives libpq `require`:
      # encrypted, certificate not verified.
      template {
        data = <<EOT
DATABASE_URL=postgres://{{ with secret "database/static-creds/flowdoc-migrate" }}{{ .Data.username }}:{{ .Data.password }}{{ end }}@postgres.flowdoc.internal:5432/flowdoc?uselibpqcompat=true&sslmode=require
EOT
        destination = "secrets/env"
        env         = true
        change_mode = "noop"
        perms       = "0600"
      }
    }
  }
}
