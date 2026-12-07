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

      # OpenBao workload-identity role: the migration database credential
      # path AND the Postgres cluster CA path (kv/data/flowdoc/postgres —
      # the same CA the API job renders) are granted here — the job holds
      # no API secrets.
      vault {
        role        = "flowdoc-migrate"
        change_mode = "noop"
      }

      # TLS-only AND server-authenticated Postgres (roles.sql pg_hba
      # gate), identical in strength to the API job (review I7
      # remediation): sslmode=verify-full verifies the server certificate
      # AND its hostname against the rendered cluster CA. The old
      # uselibpqcompat=true&sslmode=require form only encrypted — a
      # misrouted or impostor endpoint was accepted — and this job holds
      # the DDL-OWNER credential, so it must not regress to it (guarded
      # by deploy/validate.sh and nomad-production-config.test.ts).
      template {
        data = <<EOT
DATABASE_URL=postgres://{{ with secret "database/static-creds/flowdoc-migrate" }}{{ .Data.username }}:{{ .Data.password }}{{ end }}@postgres.flowdoc.internal:5432/flowdoc?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/secrets/postgres-ca.pem
EOT
        destination = "secrets/env"
        env         = true
        change_mode = "noop"
        perms       = "0600"
      }

      # The Postgres cluster CA for sslmode=verify-full server
      # authentication — the same kv/data/flowdoc/postgres CA the API
      # job renders to the same path. A batch job has nothing to restart
      # on CA rotation (change_mode = "noop"); the next scheduled
      # migration run picks the fresh CA up.
      template {
        data = <<EOT
{{ with secret "kv/data/flowdoc/postgres" }}{{ .Data.data.ca_pem }}{{ end }}
EOT
        destination = "secrets/postgres-ca.pem"
        change_mode = "noop"
        perms       = "0600"
      }
    }
  }
}
