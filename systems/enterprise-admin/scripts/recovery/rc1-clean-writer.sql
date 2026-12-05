-- Called by the RC fresh-install wrapper before any backend, worker or user.
-- Existing tenants/data without the V2 writer require a separate maintenance
-- plan and reconciliation; never silently switch an old site into this mode.
\set ON_ERROR_STOP on
\getenv recovery_generation PHARMACY_RECOVERY_GENERATION
\getenv recovery_read_grants PHARMACY_RECOVERY_READ_GRANTS
SELECT NOT (:{?recovery_generation} OR :{?recovery_read_grants}) AND NOT coalesce(starts_with(
 shobj_description(oid,'pg_database'),'pharmacy-recovery-hold'),false) AS normal_db
FROM pg_database WHERE datname=current_database() \gset
\if :normal_db
\else
 DO $$ BEGIN RAISE EXCEPTION 'NORMAL_DATABASE_BOOTSTRAP_BLOCKED'; END $$;
\endif
SELECT EXISTS(SELECT FROM public.inventory_writer_cutover WHERE generation=2) AS ready,
       NOT EXISTS(SELECT FROM public.tenants) AS new_db \gset
\if :ready
\elif :new_db
 \ir activate-inventory-ledger.sql
\else
 DO $$ BEGIN RAISE EXCEPTION 'PREEXISTING_SITE_NEEDS_RECONCILED_WRITER_CUTOVER'; END $$;
\endif
