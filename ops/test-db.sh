#!/usr/bin/env bash
set -euo pipefail
# Dedicated local test instance. No production credentials are read.
container=tyaga-integrity-pg17
if ! docker container inspect "$container" >/dev/null 2>&1; then
 docker run -d --name "$container" -e POSTGRES_PASSWORD=tyaga_test_only -p 127.0.0.1:55437:5432 postgres:17
else
 docker start "$container" >/dev/null
fi
for attempt in {1..30}; do
 if docker exec "$container" pg_isready -U postgres >/dev/null 2>&1; then break; fi
 sleep 1
done
if ! docker exec "$container" psql -U postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname='tyaga_test'" | rg -q 1; then
 docker exec "$container" psql -U postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE tyaga_test LOGIN PASSWORD 'tyaga_test_only' CREATEDB NOSUPERUSER"
fi
cd "$(dirname "$0")/.."
TYAGA_DB_TESTS=1 DB_HOST=127.0.0.1 DB_PORT=55437 DB_USER=tyaga_test DB_PASSWORD=tyaga_test_only npm test
