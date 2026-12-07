#!/usr/bin/env bash
set -euo pipefail
docker compose -f docker-compose.multi.yml config >/dev/null
docker compose -f docker-compose.ha.yml config >/dev/null
docker build -t flowdoc-multi-validate . >/dev/null
! grep -RniE 'stick|cookie' deploy/haproxy/haproxy.cfg
grep -q '/api/ready' deploy/haproxy/haproxy.cfg
grep -q '/ws/ready' deploy/haproxy/haproxy.cfg
# Structural production-config guards (the full proof — booting the real
# env validation with the rendered environment — lives in
# packages/server/src/nomad-production-config.test.ts):
#   * jwt mode must render a service token or opt out of collection routes
#     (env.ts refuses the job at boot otherwise);
#   * the production DATABASE_URL must verify the server certificate
#     (sslmode=verify-full + the rendered cluster CA), never rely on
#     encryption-only sslmode=require;
#   * the collaboration service registration must carry the /ws/ready
#     readiness check (a TCP-only registration stays healthy while
#     collaboration is fenced);
#   * the ingress must set X-Forwarded-For (trusted replacement) or the
#     per-instance limiter keys every client to the proxy's address.
grep -q 'AUTH_SERVICE_TOKEN=' deploy/nomad/flowdoc-api.nomad.hcl
grep -q 'sslmode=verify-full&sslrootcert=' deploy/nomad/flowdoc-api.nomad.hcl
# Migration job TLS hardening (review I7 remediation): the DDL-owner
# connection must verify the server certificate with the same rendered
# CA as the API job. A Nomad DSN may never regress to encryption-only
# sslmode=require — matched only in DSN position (& or a closing quote
# or end of line), so prose that mentions the word is still allowed.
grep -q 'sslmode=verify-full&sslrootcert=' deploy/nomad/flowdoc-migrate.nomad.hcl
grep -q 'destination = "secrets/postgres-ca.pem"' deploy/nomad/flowdoc-migrate.nomad.hcl
! grep -RnE 'sslmode=require(&|"|$)' deploy/nomad/
grep -q 'AUTH_DISABLE_COLLECTION_ROUTES' deploy/nomad/flowdoc-api.nomad.hcl || true
collab_service=$(sed -n '/name = "flowdoc-collab"/,/name = "flowdoc-ws-health"/p' deploy/nomad/flowdoc-api.nomad.hcl)
echo "$collab_service" | grep -q 'path     = "/ws/ready"'
echo "$collab_service" | grep -q 'port     = "ws_health"'
grep -q 'option forwardfor' deploy/haproxy/haproxy.cfg
if command -v nomad >/dev/null; then
  nomad job validate deploy/nomad/flowdoc-api.nomad.hcl
  nomad job validate deploy/nomad/flowdoc-migrate.nomad.hcl
fi
