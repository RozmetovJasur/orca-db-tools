#!/usr/bin/env bash
# Starts (or removes, with "down") the throwaway databases of the tests. Local ports only, no volumes.
set -euo pipefail
if [ "${1:-up}" = down ]; then docker rm -f dbtools-pg dbtools-my >/dev/null 2>&1 || true; exit 0; fi
docker start dbtools-pg >/dev/null 2>&1 || docker run -d --name dbtools-pg --memory 512m -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=shop \
  -p 127.0.0.1:55432:5432 "${PG_IMAGE:-postgres:17-alpine}" >/dev/null
docker start dbtools-my >/dev/null 2>&1 || docker run -d --name dbtools-my --memory 1g -e MYSQL_ROOT_PASSWORD=test -e MYSQL_DATABASE=shop \
  -p 127.0.0.1:53306:3306 "${MYSQL_IMAGE:-mysql:8.4}" >/dev/null
for _ in $(seq 120); do docker exec dbtools-pg pg_isready -h 127.0.0.1 -U test -d shop -q 2>/dev/null && break; sleep 1; done
for _ in $(seq 180); do docker exec dbtools-my mysql -h127.0.0.1 -uroot -ptest -e 'select 1' >/dev/null 2>&1 && break; sleep 1; done
