BEGIN;
-- No backfill. A stock receipt, original allocation and monetary refund are
-- independent facts. Mutable product/lot prices are never cost evidence.
ALTER TABLE sale_batch_allocations ADD COLUMN cost_evidence jsonb;
CREATE INDEX IF NOT EXISTS refund_facts_order_line_idx
  ON refund_facts (tenant_id,store_id,order_id,order_item_id);

-- Application writers already hold the product lock and write the OUT and
-- entries before the allocation. Capture only costs provable *at that point*.
-- Multiple receipt prices within one released lot/bin require a valuation
-- rule. Never choose a layer by physical FEFO, row order or current price.
CREATE FUNCTION capture_sale_cost_evidence() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  NEW.cost_evidence := (
    -- Legacy allocations carry no posted cost fact. Ignore any caller-supplied
    -- evidence. A real SALE still receives an immutable negative result when
    -- the order reference, released entries or receipt costs cannot be proved.
    WITH posted_sale AS (
      SELECT m.id, m.source_id, m.reference_id
      FROM inventory_transactions m
      WHERE (m.tenant_id,m.store_id,m.product_id,m.id)=
        (NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.movement_id)
        AND m.writer_generation=2 AND m.type='OUT' AND m.source_type='SALE'
    ), bins AS (
      SELECT e.stock_location_id, -sum(e.delta) AS qty
      FROM stock_entries e JOIN posted_sale m ON m.id=e.movement_id
      WHERE (e.tenant_id,e.store_id,e.product_id,e.batch_id,e.movement_id)=
        (NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id,NEW.movement_id)
        AND m.source_id=NEW.order_item_id AND m.reference_id=NEW.order_id
      GROUP BY e.stock_location_id
      HAVING bool_and(e.delta<0 AND e.disposition='RELEASED')
    ), layers AS (
      SELECT movement_id, min(stock_location_id) AS stock_location_id,
        min(quantity) AS quantity,min(unit_cost) AS unit_cost
      FROM receipt_cost_layers
      WHERE (tenant_id,store_id,product_id,batch_id)=(NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id)
      GROUP BY movement_id HAVING count(*)=1
    ), entries AS (
      SELECT e.stock_location_id, e.delta, e.movement_id,
        CASE WHEN m.writer_generation=2 AND m.type='IN'
          AND m.source_type IN ('INITIAL_RECEIPT','RECEIPT_DELIVERY')
          AND l.quantity=m.quantity AND m.quantity>=e.delta AND l.unit_cost=m.cost_price_at_receipt
          AND l.stock_location_id IS NOT DISTINCT FROM e.stock_location_id
          AND m.stock_location_id IS NOT DISTINCT FROM e.stock_location_id
          AND m.batch_id=e.batch_id THEN l.unit_cost
        WHEN m.writer_generation=2 AND m.source_type='RETURN_INSPECTION' AND m.type='DISPOSITION_TRANSFER'
          AND r.batch_id=e.batch_id AND r.stock_location_id=e.stock_location_id
          AND a.batch_id=e.batch_id THEN (a.cost_evidence->>'unitCost')::numeric END AS unit_cost
      FROM stock_entries e JOIN inventory_transactions m ON m.id=e.movement_id
        AND (m.tenant_id,m.store_id,m.product_id)=(e.tenant_id,e.store_id,e.product_id)
      LEFT JOIN layers l ON l.movement_id=m.id AND e.delta>0
      LEFT JOIN physical_returns r ON m.source_type='RETURN_INSPECTION'
        AND (r.tenant_id,r.store_id,r.product_id,r.id)=(m.tenant_id,m.store_id,m.product_id,m.source_revision)
      LEFT JOIN sale_batch_allocations a ON (a.tenant_id,a.store_id,a.product_id,a.id)=
        (r.tenant_id,r.store_id,r.product_id,r.allocation_id)
      WHERE (e.tenant_id,e.store_id,e.product_id,e.batch_id)=
        (NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id) AND e.disposition='RELEASED'
    ), evidence AS (
      SELECT b.stock_location_id,b.qty,
        CASE WHEN sum(e.delta)>=0 AND bool_and(e.delta<0 OR e.unit_cost IS NOT NULL)
          AND min(e.unit_cost)=max(e.unit_cost) THEN min(e.unit_cost) END AS price,
        jsonb_agg(e.movement_id ORDER BY e.movement_id) FILTER (WHERE e.delta>0) AS sources
      FROM bins b LEFT JOIN entries e ON e.stock_location_id IS NOT DISTINCT FROM b.stock_location_id
      GROUP BY b.stock_location_id,b.qty
    )
    SELECT CASE WHEN NOT EXISTS (SELECT FROM posted_sale) THEN NULL
      WHEN sum(qty)=NEW.quantity AND bool_and(price IS NOT NULL) THEN
      jsonb_build_object('version',1,'amount',trim_scale(sum(qty*price))::text,
        'unitCost',CASE WHEN min(price)=max(price) THEN trim_scale(min(price))::text END,
        'bins',jsonb_agg(jsonb_build_object('locationId',stock_location_id,'quantity',qty,
          'unitCost',trim_scale(price)::text,'sourceMovements',sources) ORDER BY stock_location_id))
      ELSE jsonb_build_object('version',1,'reason','COST_UNPROVEN') END FROM evidence
  );
  RETURN NEW;
END $$;

-- PostgreSQL runs same-kind triggers alphabetically. assign_store must run first.
CREATE TRIGGER capture_sale_cost BEFORE INSERT ON sale_batch_allocations
  FOR EACH ROW EXECUTE FUNCTION capture_sale_cost_evidence();
CREATE TRIGGER immutable_sale_cost BEFORE UPDATE ON sale_batch_allocations
  FOR EACH ROW WHEN (OLD.cost_evidence IS NOT NULL OR NEW.cost_evidence IS NOT NULL)
  EXECUTE FUNCTION reject_posted_fact_mutation();
CREATE TRIGGER retain_sale_cost BEFORE DELETE ON sale_batch_allocations
  FOR EACH ROW WHEN (OLD.cost_evidence IS NOT NULL)
  EXECUTE FUNCTION reject_posted_fact_mutation();
CREATE TRIGGER retain_all_sale_costs BEFORE TRUNCATE ON sale_batch_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION reject_posted_fact_mutation();
COMMIT;
