#!/usr/bin/env bash
# SQL-only upgrade test. Runs entirely inside a fresh offline Docker PG15.
set -euo pipefail
cd "$(dirname "$0")/.."
db=$(docker run -d --rm --pull=never --network none --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:15)
trap 'docker stop --time 2 "$db" >/dev/null' EXIT
sql() { docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$1"; }
for ((i=0; i<60; i++)); do
  # Probe TCP inside the container; the entrypoint's temporary init server is socket-only.
  if docker exec "$db" pg_isready -q -h 127.0.0.1; then break; fi
  sleep 1
done
first=prisma/migrations/20261203010000_store_identity/migration.sql
for migration in prisma/migrations/*/migration.sql; do
  [[ "$migration" < "$first" ]] || break
  sql postgres < "$migration"
done
sql postgres <<'SQL'
INSERT INTO tenants(id,name,slug) VALUES ('a','TEST A','a'),('b','TEST B','b');
INSERT INTO users(id,email,full_name,password_hash,tenant_id,updated_at)
  VALUES ('ua','fixture@example.invalid','Synthetic','unused','a',now());
INSERT INTO roles(id,name,tenant_id,updated_at) VALUES ('ra','Synthetic','a',now());
INSERT INTO user_roles(user_id,role_id) VALUES ('ua','ra');
INSERT INTO products(id,sku,name,tenant_id,cost_price,retail_price,updated_at,stock_quantity)
  VALUES ('pa','TEST','TEST','a',6,20,now(),5);
INSERT INTO product_batches(id,product_id,tenant_id,batch_number,expiry_date,quantity,cost_price)
  VALUES ('ba','pa','a','LOT','2099-01-01',5,6);
INSERT INTO customers(id,tenant_id,updated_at) VALUES ('ca','a',now());
INSERT INTO orders(id,customer_id,tenant_id,total_amount,updated_at) VALUES ('oa','ca','a',60,now());
INSERT INTO checkout_commands(id,tenant_id,kind,command_id,payload_hash,status,order_id,result,completed_at)
  VALUES ('cmd','a','checkout','original','hash','SUCCEEDED','oa','{"id":"oa","total":"60.0000"}',now());
INSERT INTO audit_logs(id,action,resource_type,resource_id,tenant_id) VALUES ('audit','test','test','test','a');
CREATE DATABASE ambiguous TEMPLATE postgres;
SQL
sql ambiguous <<'SQL'
INSERT INTO product_batches(id,product_id,tenant_id,batch_number,expiry_date,quantity,cost_price)
  VALUES ('old-batch','pa','b','BAD','2099-01-01',3,6);
INSERT INTO shifts(id,tenant_id,staff_id) VALUES ('bad-shift','b','ua');
INSERT INTO orders(id,customer_id,tenant_id,total_amount,updated_at,sales_staff_id)
  VALUES ('bad-order','ca','b',0,now(),'ua');
INSERT INTO order_items(id,order_id,product_id,quantity,unit_price) VALUES ('bad-line','bad-order','pa',1,20);
INSERT INTO order_payments(id,order_id,tenant_id,method,amount) VALUES ('bad-payment','oa','b','CASH',20);
INSERT INTO daily_settlements(id,tenant_id,shift_id,date) VALUES ('bad-day','a','bad-shift',now());
INSERT INTO inventory_transactions(id,product_id,tenant_id,type,quantity) VALUES ('bad-movement','pa','b','OUT',1);
INSERT INTO roles(id,name,tenant_id,updated_at) VALUES ('rb','test','b',now());
INSERT INTO user_roles(user_id,role_id) VALUES ('ua','rb');
INSERT INTO audit_logs(id,user_id,action,resource_type,resource_id,tenant_id)
  VALUES ('bad-audit','ua','test','test','test','b');
INSERT INTO tenants(id,name,slug) VALUES ('empty','  ','empty');
UPDATE orders SET shift_id='bad-shift' WHERE id='oa';
SQL

# Compare every returned row against expected blockers, including two reasons
# on one order and a composite user/role identifier. NULL means no store chosen.
report=$(<prisma/diagnostics/preflight-store-upgrade.sql)
report=${report%;}
report_rows() { sql "$1" <<<"BEGIN READ ONLY; WITH rows AS ($report) $2; COMMIT;"; }
expect() { if [[ "$1" != "$2" ]]; then echo "Expected [$2], got [$1]" >&2; exit 1; fi; }
expect "$(report_rows ambiguous "SELECT count(*) FROM rows WHERE mapping_status='BLOCKED' AND target_store_id IS NOT NULL")" 0
actual=$(report_rows ambiguous "SELECT record_key::text || ' ' || array_to_string(reasons, ',') FROM rows
  WHERE mapping_status='BLOCKED' ORDER BY record_key::text COLLATE \"C\"")
expect "$actual" '["bad-audit"] ACTOR_OUTSIDE_AUDIT_TENANT
["bad-day"] SHIFT_OUTSIDE_SETTLEMENT_TENANT
["bad-line"] PRODUCT_OUTSIDE_ORDER_TENANT
["bad-movement"] PRODUCT_OUTSIDE_MOVEMENT_TENANT
["bad-order"] CUSTOMER_OUTSIDE_ORDER_TENANT,STAFF_OUTSIDE_ORDER_TENANT
["bad-payment"] ORDER_OUTSIDE_PAYMENT_TENANT
["bad-shift"] STAFF_OUTSIDE_SHIFT_TENANT
["empty"] PRIMARY_STORE_NAME_EMPTY
["oa"] SHIFT_OUTSIDE_ORDER_TENANT
["old-batch"] PRODUCT_OUTSIDE_BATCH_TENANT
["ua", "rb"] ROLE_OUTSIDE_USER_TENANT'

# Leave only the malformed lot in a separate v1 copy to exercise its precise
# migration failure. No retroactive FK disabling or fixture repair.
sql postgres <<'SQL'
CREATE DATABASE bad_lot TEMPLATE postgres;
SQL
sql bad_lot <<'SQL'
INSERT INTO product_batches(id,product_id,tenant_id,batch_number,expiry_date,quantity,cost_price)
  VALUES ('old','pa','b','OLD','2099-01-01',3,6);
SQL
if failure=$(sql bad_lot <"$first" 2>&1); then echo 'Malformed lot upgrade unexpectedly passed' >&2; exit 1; fi
[[ "$failure" == *"product_batches_product_id_tenant_id_fkey"* ]] || { echo "$failure" >&2; exit 1; }
expect "$(sql bad_lot <<<"SELECT to_regclass('public.stores') IS NULL AND EXISTS
  (SELECT FROM product_batches WHERE id='old' AND product_id='pa' AND tenant_id='b' AND quantity=3)")" t

expect "$(report_rows postgres "SELECT count(*) FROM rows WHERE mapping_status='BLOCKED'")" 0
expect "$(report_rows postgres "SELECT mapping_status FROM rows WHERE source_table='audit_logs' AND target_store_id IS NULL")" UNKNOWN_STORE
expect "$(report_rows postgres "SELECT mapping_status FROM rows WHERE source_table='user_roles' AND target_store_id IS NULL")" TENANT_ONLY
expect "$(report_rows postgres "SELECT target_store_id FROM rows WHERE source_table='checkout_commands' AND mapping_status='PRIMARY_STORE'")" a
receipt=$(sql postgres <<<"SELECT to_jsonb(c) FROM checkout_commands c")
scope_migration=prisma/migrations/20261203017000_single_store_inventory_scope/migration.sql
for migration in prisma/migrations/20261203*/migration.sql; do
  if [[ "$migration" != "$scope_migration" ]]; then
    sql postgres < "$migration"
    continue
  fi
  sql postgres <<<"INSERT INTO stores(id,tenant_id,code,name,archived_at) VALUES ('b2','b','SECOND','B2',now())"
  # Make the ordinary tenant -> primary store write overlap the actual DDL.
  # The older store -> tenant lock order deadlocks under this same schedule.
  sql postgres <<'SQL' &
SET application_name='provisioning_fixture';
SET statement_timeout='15s';
BEGIN;
UPDATE tenants SET name='TEST A updated' WHERE id='a';
DO $$
BEGIN
    LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (SELECT FROM pg_stat_activity WHERE application_name='scope_upgrade'
            AND (wait_event_type='Lock' OR wait_event='PgSleep'));
        PERFORM pg_sleep(0.05);
    END LOOP;
END $$;
INSERT INTO tenants(id,name,slug) VALUES ('c','TEST C','c');
INSERT INTO stores(id,tenant_id,code,name) VALUES ('c2','c','SECOND','C2');
COMMIT;
SQL
  writer_pid=$!
  ready=f
  for ((i=0; i<80; i++)); do
    ready=$(sql postgres <<<"SELECT EXISTS (SELECT FROM pg_stat_activity a JOIN pg_locks l USING(pid)
      WHERE a.application_name='provisioning_fixture' AND l.relation='tenants'::regclass AND l.mode='RowExclusiveLock' AND l.granted)")
    [[ "$ready" == t ]] && break
    sleep 0.05
  done
  expect "$ready" t
  { echo "SET application_name='scope_upgrade';"; cat "$migration"; } | sql postgres
  wait "$writer_pid"
  expect "$(sql postgres <<<"SELECT string_agg(id || '=' || has_secondary_stock_scope, ',' ORDER BY id) FROM tenants")" 'a=false,b=true,c=true'
  sql postgres <<<"BEGIN; INSERT INTO stores(id,tenant_id,code,name) VALUES ('a2','a','SECOND','A2'); ROLLBACK;
    UPDATE stores SET archived_at=now() WHERE id='c2'; DELETE FROM stores WHERE id='c2';"
  expect "$(sql postgres <<<"SELECT string_agg(id || '=' || has_secondary_stock_scope, ',' ORDER BY id) FROM tenants")" 'a=false,b=true,c=true'
done
expect "$(sql postgres <<<"SELECT to_jsonb(c)-ARRAY['store_id','actor_id','payload_version','result_version','expected_revision'] FROM checkout_commands c")" "$receipt"
expect "$(sql postgres <<<"SELECT (SELECT store_id FROM checkout_commands)='a' AND
  (SELECT quantity FROM stock_balances WHERE batch_id='ba' AND stock_location_id IS NULL)=5 AND
  (SELECT sum(delta) FROM stock_entries WHERE batch_id='ba' AND stock_location_id IS NULL)=5 AND
  NOT EXISTS (SELECT FROM receipt_cost_layers) AND (SELECT store_id FROM audit_logs WHERE id='audit') IS NULL")" t
sql postgres <<<"SELECT 'PASS PostgreSQL ' || current_setting('server_version') || ' | v1 store-scope diagnostic, rollback, retained receipt and unknown opening bin'"
