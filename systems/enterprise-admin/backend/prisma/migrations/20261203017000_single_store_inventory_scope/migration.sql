BEGIN;
-- A tenant insert also writes its primary store. Never wait for one table
-- while holding the other against a live provisioning transaction.
DO $$
BEGIN
    FOR attempt IN 1..120 LOOP
        BEGIN
            LOCK TABLE tenants IN ACCESS EXCLUSIVE MODE NOWAIT;
            LOCK TABLE stores IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            -- This subtransaction has released any first lock it acquired.
            IF attempt = 120 THEN RAISE; END IF;
        END;
        PERFORM pg_sleep(0.25);
    END LOOP;
END $$;
SET LOCAL row_security = off;
ALTER TABLE tenants ADD COLUMN has_secondary_stock_scope boolean NOT NULL DEFAULT false;
UPDATE tenants t SET has_secondary_stock_scope = true
WHERE EXISTS (SELECT FROM stores s WHERE s.tenant_id = t.id AND s.id <> t.id);

-- Keep this historical condition after archival or deletion: the old product
-- cache has no store dimension. Runtime logins cannot write tenants or stores.
CREATE FUNCTION mark_secondary_stock_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE tenants SET has_secondary_stock_scope = true
    WHERE id = NEW.tenant_id AND NOT has_secondary_stock_scope;
    RETURN NEW;
END $$;
CREATE TRIGGER mark_secondary_stock_scope AFTER INSERT OR UPDATE OF tenant_id, id ON stores
    FOR EACH ROW WHEN (NEW.id <> NEW.tenant_id) EXECUTE FUNCTION mark_secondary_stock_scope();
DO $$
DECLARE app_schema text := current_schema();
BEGIN
    EXECUTE format('ALTER FUNCTION %I.mark_secondary_stock_scope() SET search_path TO pg_catalog, %I, pg_temp', app_schema, app_schema);
END $$;
REVOKE ALL ON FUNCTION mark_secondary_stock_scope() FROM PUBLIC;
COMMIT;
