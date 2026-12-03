-- The migration owner installs these trigger functions in the application schema.
-- Resolve only catalog and application objects, with temporary relations last.
DO $$
DECLARE app_schema text := current_schema();
BEGIN
    EXECUTE format('ALTER FUNCTION %I.provision_primary_store() SET search_path TO pg_catalog, %I, pg_temp',
                   app_schema, app_schema);
    EXECUTE format('ALTER FUNCTION %I.provision_primary_membership() SET search_path TO pg_catalog, %I, pg_temp',
                   app_schema, app_schema);
END $$;
