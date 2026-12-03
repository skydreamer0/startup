#!/usr/bin/env bash
# Run from any directory with the backend lockfile installed and Docker available.
set -euo pipefail
cd "$(dirname "$0")/.."
container_id=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_DB=checkout_http_recovery_refund -e POSTGRES_USER=test -e POSTGRES_PASSWORD=synthetic postgres:15)
trap 'docker rm -f "$container_id" >/dev/null' EXIT
for n in {1..60}; do
  if docker exec "$container_id" pg_isready -h 127.0.0.1 -U test >/dev/null; then break; fi
  sleep 1
done
port=$(docker port "$container_id" 5432/tcp)
[[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export DATABASE_URL="postgresql://test:synthetic@${port}/checkout_http_recovery_refund"
export REFUND_TEST_DATABASE_URL="$DATABASE_URL" NODE_ENV=test PHARMACY_FINANCE_PROFILE=TEST_ONLY_V1
export JWT_ACCESS_SECRET=synthetic-refund-command-native-access JWT_REFRESH_SECRET=synthetic-refund-command-native-refresh
node_modules/.bin/prisma migrate deploy
docker exec -i "$container_id" psql -v ON_ERROR_STOP=1 -U test -d checkout_http_recovery_refund <<'SQL'
CREATE ROLE refund_runtime LOGIN PASSWORD 'synthetic' NOSUPERUSER NOBYPASSRLS;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO refund_runtime;
GRANT UPDATE ON shifts TO refund_runtime;
GRANT INSERT, UPDATE ON checkout_commands, orders, order_number_counters, products, product_batches TO refund_runtime;
GRANT INSERT ON order_items, order_payments, inventory_transactions, sale_batch_allocations, refund_facts TO refund_runtime;
SQL
export DATABASE_URL="postgresql://refund_runtime:synthetic@${port}/checkout_http_recovery_refund"
node_modules/.bin/vitest run src/__tests__/refund-command.native.test.ts
