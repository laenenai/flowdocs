#!/usr/bin/env bash
set -euo pipefail
docker compose -f docker-compose.multi.yml config >/dev/null
docker compose -f docker-compose.ha.yml config >/dev/null
docker build -t flowdoc-multi-validate . >/dev/null
! grep -RniE 'stick|cookie' deploy/haproxy/haproxy.cfg
grep -q '/api/ready' deploy/haproxy/haproxy.cfg
grep -q '/ws/ready' deploy/haproxy/haproxy.cfg
if command -v nomad >/dev/null; then
  nomad job validate deploy/nomad/flowdoc-api.nomad.hcl
  nomad job validate deploy/nomad/flowdoc-migrate.nomad.hcl
fi
