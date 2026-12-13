BEGIN;

-- The runtime has SELECT only on stores and stock_locations. The product
-- writer lock and FK KEY SHARE locks do not conflict with archived_at updates.
-- Pin the two SHARE locks to an inserted, RLS-checked row. No callable entry
-- point, DML, grants, dynamic SQL at runtime or change to existing stock.
DO $install$ BEGIN
EXECUTE format($ddl$
CREATE FUNCTION %1$I.hold_posting_location() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,%1$I,pg_temp AS $fn$
DECLARE bin text;
BEGIN
  IF TG_TABLE_NAME='stock_reservation_events' THEN
    SELECT r.stock_location_id INTO STRICT bin FROM %1$I.stock_reservations r
      WHERE (r.tenant_id,r.store_id,r.id)=(NEW.tenant_id,NEW.store_id,NEW.reservation_id);
  ELSE
    bin := NEW.stock_location_id;
  END IF;

  PERFORM 1 FROM %1$I.stores st
    WHERE (st.tenant_id,st.id)=(NEW.tenant_id,NEW.store_id) AND st.archived_at IS NULL
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock_posting_ineligible' USING ERRCODE='23514';
  END IF;

  -- A legacy unassigned entry is not an archived bin. Never infer a location.
  IF bin IS NOT NULL THEN
    PERFORM 1 FROM %1$I.stock_locations l
      WHERE (l.tenant_id,l.store_id,l.id)=(NEW.tenant_id,NEW.store_id,bin) AND l.archived_at IS NULL
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'stock_posting_ineligible' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END $fn$
$ddl$,current_schema());
END $install$;
REVOKE ALL ON FUNCTION hold_posting_location() FROM PUBLIC;

-- After the location lock, use the caller's existing RLS scope and privileges
-- for lot and movement checks. No eligibility rule applies to a release,
-- cancellation, expiry or acknowledgement. Those never post physical stock.
CREATE FUNCTION check_posting_eligibility() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE sku text;
        lot text;
        expiry timestamp;
        checked_at timestamptz;
        prior_deadline timestamptz;
        movement record;
BEGIN
  IF TG_TABLE_NAME='stock_entries' THEN
    SELECT m.type,m.source_type,m.writer_generation INTO STRICT movement
      FROM inventory_transactions m
      WHERE (m.tenant_id,m.store_id,m.product_id,m.id)
          =(NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.movement_id);
    IF movement.source_type='SALE' THEN
      -- The sale movement can span bins. Its own location is null. Check
      -- every real entry and its exact remaining balance, even for old POS.
      IF movement.type<>'OUT' OR movement.writer_generation<>2 OR NEW.delta>=0 OR NEW.disposition<>'RELEASED'
        OR NOT EXISTS (SELECT FROM stock_balances s
          WHERE (s.tenant_id,s.store_id,s.product_id,s.batch_id,s.disposition)
              =(NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id,NEW.disposition)
            AND s.stock_location_id IS NOT DISTINCT FROM NEW.stock_location_id
            AND s.quantity>=s.reserved)
      THEN
        RAISE EXCEPTION 'stock_posting_ineligible' USING ERRCODE='23514';
      END IF;
    ELSIF (NEW.delta>0 AND NEW.disposition='RELEASED'
      AND movement.source_type IN ('INITIAL_RECEIPT','RECEIPT_DELIVERY','RETURN_INSPECTION','LOT_STATUS_CHANGE')) IS NOT TRUE THEN
      -- Quarantine, disposal, blocking and historical observations are not
      -- new releases. Their location was still checked by the first trigger.
      RETURN NULL;
    END IF;
    sku := NEW.product_id;
    lot := NEW.batch_id;
  ELSIF TG_TABLE_NAME='stock_reservation_events' THEN
    SELECT r.product_id,r.batch_id INTO STRICT sku,lot FROM stock_reservations r
      WHERE (r.tenant_id,r.store_id,r.id)=(NEW.tenant_id,NEW.store_id,NEW.reservation_id);
    IF NEW.action IN ('RENEW','FULFILL') THEN
      SELECT e.expires_at INTO STRICT prior_deadline FROM stock_reservation_events e
        WHERE (e.tenant_id,e.store_id,e.reservation_id,e.revision)
            =(NEW.tenant_id,NEW.store_id,NEW.reservation_id,NEW.revision-1);
    END IF;
  ELSE
    expiry := NEW.expiry_date;
  END IF;

  IF TG_TABLE_NAME <> 'receipt_approvals' THEN
    SELECT b.expiry_date INTO expiry FROM product_batches b
      WHERE (b.tenant_id,b.store_id,b.product_id,b.id)=(NEW.tenant_id,NEW.store_id,sku,lot)
        AND b.status='RELEASED' FOR SHARE;
  END IF;
  -- Do not sample the clock until all lock waits have finished. Prisma
  -- stores these instants as UTC timestamp without time zone.
  checked_at := clock_timestamp();
  IF expiry IS NULL OR NOT isfinite(expiry) OR
     ((expiry AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Taipei')::date <= (checked_at AT TIME ZONE 'Asia/Taipei')::date THEN
    RAISE EXCEPTION 'stock_posting_ineligible' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='stock_reservation_events' THEN
    IF NOT isfinite(NEW.expires_at) OR NEW.expires_at<=checked_at OR prior_deadline<=checked_at THEN
      RAISE EXCEPTION 'stock_posting_ineligible' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
DO $$ BEGIN
  EXECUTE format('ALTER FUNCTION %I.check_posting_eligibility() SET search_path TO pg_catalog, %I, pg_temp',
    current_schema(),current_schema());
END $$;
REVOKE ALL ON FUNCTION check_posting_eligibility() FROM PUBLIC;

-- AFTER INSERT keeps existing FK and RLS checks first. PostgreSQL orders
-- triggers for the same event by name. Lock before checking the deadline.
CREATE TRIGGER stock_10_location AFTER INSERT ON purchase_lines
  FOR EACH ROW EXECUTE FUNCTION hold_posting_location();
CREATE TRIGGER stock_10_location AFTER INSERT ON receipt_approvals
  FOR EACH ROW EXECUTE FUNCTION hold_posting_location();
CREATE TRIGGER stock_20_eligibility AFTER INSERT ON receipt_approvals
  FOR EACH ROW WHEN (NEW.released>0) EXECUTE FUNCTION check_posting_eligibility();
-- A wholly rejected delivery has no movement or stock entries.
CREATE TRIGGER stock_10_location AFTER INSERT ON receipt_deliveries
  FOR EACH ROW WHEN (NEW.movement_id IS NULL) EXECUTE FUNCTION hold_posting_location();
CREATE TRIGGER stock_10_location AFTER INSERT ON stock_entries
  FOR EACH ROW EXECUTE FUNCTION hold_posting_location();
CREATE TRIGGER stock_20_eligibility AFTER INSERT ON stock_entries
  FOR EACH ROW EXECUTE FUNCTION check_posting_eligibility();
CREATE TRIGGER stock_10_location AFTER INSERT ON stock_reservation_events
  FOR EACH ROW WHEN (NEW.action IN ('RESERVE','RENEW','FULFILL')) EXECUTE FUNCTION hold_posting_location();
CREATE TRIGGER stock_20_eligibility AFTER INSERT ON stock_reservation_events
  FOR EACH ROW WHEN (NEW.action IN ('RESERVE','RENEW','FULFILL')) EXECUTE FUNCTION check_posting_eligibility();

COMMIT;
