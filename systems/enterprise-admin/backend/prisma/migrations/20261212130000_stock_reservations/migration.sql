BEGIN;

-- Existing reserved amounts stay untouched. Only explicit, located, released balances can
-- back a new demand line. No inference of owners, bins or expirations from older stock.
ALTER TABLE stock_balances ADD CONSTRAINT stock_balance_reservation_key
  UNIQUE (id, tenant_id, store_id, product_id, batch_id, stock_location_id, disposition);
CREATE TABLE stock_reservations (
  tenant_id text NOT NULL,
  store_id text NOT NULL,
  id text NOT NULL,
  customer_id text NOT NULL,
  product_id text NOT NULL,
  batch_id text NOT NULL,
  stock_location_id text NOT NULL,
  balance_id text NOT NULL,
  disposition "BatchStockStatus" NOT NULL DEFAULT 'RELEASED' CHECK (disposition = 'RELEASED'),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (tenant_id, store_id, id),
  FOREIGN KEY (customer_id, tenant_id) REFERENCES customers(id, tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (balance_id, tenant_id, store_id, product_id, batch_id, stock_location_id, disposition)
    REFERENCES stock_balances(id, tenant_id, store_id, product_id, batch_id, stock_location_id, disposition)
    ON DELETE RESTRICT
);
CREATE INDEX stock_reservations_by_product ON stock_reservations(tenant_id, store_id, product_id, balance_id);

-- Append-only revisions, never physical entries. Delivery records a normal paid order.
CREATE TABLE stock_reservation_events (
  tenant_id text NOT NULL,
  store_id text NOT NULL,
  reservation_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  action text NOT NULL CHECK (action IN ('RESERVE','RENEW','RELEASE','CANCEL','EXPIRE','FULFILL','ACK')),
  units integer NOT NULL CHECK (units >= 0),
  remaining integer NOT NULL CHECK (remaining >= 0),
  delivered integer NOT NULL CHECK (delivered >= 0),
  expires_at timestamptz(3) NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  actor_id text NOT NULL,
  command_id text NOT NULL,
  order_id text,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  PRIMARY KEY (tenant_id, store_id, reservation_id, revision),
  UNIQUE (tenant_id, store_id, action, command_id),
  UNIQUE (tenant_id, store_id, action, order_id),
  FOREIGN KEY (tenant_id, store_id, reservation_id) REFERENCES stock_reservations(tenant_id, store_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_id, tenant_id) REFERENCES users(id, tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id, store_id, tenant_id) REFERENCES orders(id, store_id, tenant_id) ON DELETE RESTRICT,
  CHECK ((action = 'RESERVE') = (revision = 1)),
  CHECK ((action IN ('FULFILL','ACK')) = (order_id IS NOT NULL)),
  CHECK ((action IN ('ACK','RENEW')) = (units = 0)),
  CHECK (action NOT IN ('CANCEL','EXPIRE') OR remaining = 0)
);
CREATE INDEX stock_reservation_expiry ON stock_reservation_events(tenant_id, store_id, expires_at, reservation_id)
  WHERE remaining > 0;
DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['stock_reservations','stock_reservation_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY active_store_scope ON %I USING (pharmacy_active_scope(tenant_id,store_id))
      WITH CHECK (pharmacy_active_scope(tenant_id,store_id))', relation);
    EXECUTE format('CREATE TRIGGER immutable_fact BEFORE UPDATE OR DELETE OR TRUNCATE ON %I
      FOR EACH STATEMENT EXECUTE FUNCTION reject_posted_fact_mutation()', relation);
  END LOOP;
END $$;
-- A stale writer cannot lower occupancy below a surviving claim. Check at
-- commit, after the paired revision and the physical sale have both posted.
-- Extra occupancy from before this migration is conserved, never assigned.
CREATE FUNCTION protect_reserved_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE final_reserved integer;
        claimed bigint;
        target text;
BEGIN
  IF TG_TABLE_NAME='stock_reservations' THEN
    target := NEW.balance_id;
    IF NOT EXISTS (SELECT FROM stock_reservation_events e
      WHERE (e.tenant_id,e.store_id,e.reservation_id)=(NEW.tenant_id,NEW.store_id,NEW.id)
        AND e.revision=1 AND e.units=NEW.quantity AND e.remaining=NEW.quantity AND e.delivered=0) THEN
      RAISE EXCEPTION 'reservation missing matching opening revision' USING ERRCODE='23514';
    END IF;
  ELSE
    target := NEW.id;
  END IF;
  SELECT b.reserved INTO STRICT final_reserved
    FROM stock_balances b WHERE b.id=target AND b.tenant_id=NEW.tenant_id AND b.store_id=NEW.store_id;
  SELECT coalesce(sum(last.remaining),0) INTO claimed
    FROM stock_reservations r
    CROSS JOIN LATERAL (
      SELECT e.remaining FROM stock_reservation_events e
      WHERE (e.tenant_id,e.store_id,e.reservation_id)=(r.tenant_id,r.store_id,r.id)
      ORDER BY e.revision DESC LIMIT 1
    ) last
    WHERE (r.tenant_id,r.store_id,r.product_id,r.balance_id)=(NEW.tenant_id,NEW.store_id,NEW.product_id,target);
  IF final_reserved < claimed THEN
    RAISE EXCEPTION 'balance below committed reservations' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER reservation_opening
  AFTER INSERT ON stock_reservations DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION protect_reserved_balance();
CREATE CONSTRAINT TRIGGER protect_reserved_balance
  AFTER UPDATE OF reserved ON stock_balances DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.reserved < OLD.reserved)
  EXECUTE FUNCTION protect_reserved_balance();
COMMIT;
