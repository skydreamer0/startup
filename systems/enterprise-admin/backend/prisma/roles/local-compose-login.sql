-- The local compose database owns this dedicated login. Production provisions its own login.
\set ON_ERROR_STOP on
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
\getenv local_runtime_password PHARMACY_RUNTIME_PASSWORD
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'runtime_role', :'local_runtime_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname=:'runtime_role') \gexec
