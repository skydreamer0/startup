-- Run as migration owner with psql -v runtime_role=... after prisma migrate deploy.
-- The named login must already exist and be distinct from the migration owner.
\set ON_ERROR_STOP on
BEGIN;
\getenv recovery_generation PHARMACY_RECOVERY_GENERATION
\getenv recovery_read_grants PHARMACY_RECOVERY_READ_GRANTS
SELECT NOT (:{?recovery_generation} OR :{?recovery_read_grants}) AND
  NOT COALESCE(pg_catalog.starts_with(pg_catalog.shobj_description(d.oid, 'pg_database'), 'pharmacy-recovery-hold'), false)
  AS normal_bootstrap_allowed
FROM pg_catalog.pg_database d WHERE d.datname=pg_catalog.current_database()
\gset
\if :normal_bootstrap_allowed
\else
DO $$ BEGIN RAISE EXCEPTION 'NORMAL_DATABASE_BOOTSTRAP_BLOCKED'; END $$;
\endif
SELECT set_config('pharmacy.grant_target', :'runtime_role', true);
DO $$
DECLARE r name := current_setting('pharmacy.grant_target');
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=r AND rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member = r::regrole)
    OR EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace AND relowner=r::regrole)
    OR EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba=r::regrole) THEN
    RAISE EXCEPTION 'runtime login must be unprivileged, separate from database and relation owners';
  END IF;
END $$;
-- These capabilities are available to a role administrator for explicit assignment.
INSERT INTO permissions (id, action, resource, description, updated_at)
VALUES (gen_random_uuid()::text, 'register', 'refund', 'Register a refund against an original payment', now()),
       (gen_random_uuid()::text, 'release', 'product_batches', 'Release an inspected product batch', now())
ON CONFLICT (action, resource) DO NOTHING;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON ALL TABLES IN SCHEMA public TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.pharmacy_may_open_colleague_shift(text) TO :"runtime_role";
GRANT INSERT, UPDATE, DELETE ON users, roles, role_permissions, user_roles, customers, tags, customer_tags,
  interactions, suppliers, product_categories, products, orders, order_items, order_payments, expenses,
  shifts, daily_settlements, accounting_sync_logs, message_broadcasts, receiving_drafts, product_batches TO :"runtime_role";
GRANT INSERT ON stock_reservations, stock_reservation_events TO :"runtime_role";
GRANT INSERT, UPDATE ON product_packages, product_package_revisions, checkout_commands,
  order_number_counters, purchase_lines, stock_balances, physical_returns TO :"runtime_role";
GRANT INSERT ON inventory_transactions, sale_batch_allocations, product_batch_changes, audit_logs,
  product_package_identifiers, receiving_draft_revisions, stock_entries, receipt_cost_layers, receipt_approvals,
  receipt_deliveries, refund_facts, store_day_closes, store_policy_events TO :"runtime_role";
GRANT INSERT (tenant_id,store_id,owner_id,asset_id,source_sha256,predecessor),
  UPDATE (state,fence,lease_owner,claimed_at,lease_until,available_at,last_error) ON receipt_ocr_jobs TO :"runtime_role";
GRANT INSERT (job_id,binary_sha256,proposal) ON receipt_ocr_proposals TO :"runtime_role";
GRANT INSERT (id,tenant_id,store_id,owner_id,order_id,device_id,document_sha256),
  UPDATE (state) ON receipt_device_intents TO :"runtime_role";
GRANT INSERT (event_id,tenant_id,store_id,command_id),
  UPDATE (state,fence,lease_owner,lease_until) ON receipt_posted_events TO :"runtime_role";
GRANT INSERT (event_id,tenant_id,store_id) ON receipt_posted_index TO :"runtime_role";
GRANT INSERT (id,tenant_id,store_id,owner_id,draft_id,draft_revision,sha256,byte_length,media_type),
  UPDATE (state,ready_at) ON receipt_original_revisions TO :"runtime_role";
-- Only the local Compose bootstrap supplies this psql variable. Rotate after
-- verifying the named login, in the same transaction as its checked grants.
\if :{?local_runtime_password}
SELECT format('ALTER ROLE %I PASSWORD %L', :'runtime_role', :'local_runtime_password') \gexec
\endif
COMMIT;
