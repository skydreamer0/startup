BEGIN;
-- Leave every existing movement and allocation as recorded. A move is not a
-- receipt, and it never creates another financial ledger or receipt cost layer.
ALTER TABLE inventory_transactions ADD COLUMN transfer_cost_evidence jsonb;

-- Same proof for a sale and an internal move. A transfer snapshots its source
-- BEFORE its two entries. A sale is evidenced AFTER its own debit. The product
-- lock serializes both paths. Each proof refers only to direct positive entries
-- already present at that bin, so even A -> B -> A cannot recurse or form a
-- circular valuation. Never look at the current product or lot price.
CREATE OR REPLACE FUNCTION capture_sale_cost_evidence() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  moving boolean := TG_TABLE_NAME='inventory_transactions';
  sale_id text;
  line_id text;
  sale_order text;
  from_bin text;
  proof jsonb;
BEGIN
  IF moving THEN
    NEW.transfer_cost_evidence := NULL;
    IF NEW.type IS DISTINCT FROM 'LOCATION_TRANSFER' THEN RETURN NEW; END IF;
    NEW.transfer_cost_evidence := jsonb_build_object('version',1,'reason','COST_UNPROVEN');
    IF (NEW.writer_generation=2 AND NEW.source_type='STOCK_MOVE' AND NEW.batch_id IS NOT NULL
      AND NEW.quantity>0 AND NEW.stock_location_id<>NEW.reference_id AND NEW.command_id=NEW.source_id
      AND NEW.cost_price_at_receipt IS NULL AND NEW.reversal_of IS NULL
      AND EXISTS (SELECT FROM checkout_commands c WHERE
        (c.tenant_id,c.store_id,c.actor_id,c.kind,c.command_id,c.payload_hash)=
        (NEW.tenant_id,NEW.store_id,NEW.actor_id,NEW.source_type,NEW.command_id,NEW.source_revision)
        AND c.status='PENDING' AND c.payload_version=2 AND c.result_version=2 AND c.expected_revision=0)
    ) IS NOT TRUE THEN RETURN NEW; END IF;
    from_bin := NEW.stock_location_id;
  ELSE
    sale_id := NEW.movement_id;
    line_id := NEW.order_item_id;
    sale_order := NEW.order_id;
  END IF;

  proof := (
    WITH posted_sale AS (
      SELECT m.id, m.source_id, m.reference_id
      FROM inventory_transactions m
      WHERE (m.tenant_id,m.store_id,m.product_id,m.id)=
        (NEW.tenant_id,NEW.store_id,NEW.product_id,sale_id)
        AND m.writer_generation=2 AND m.type='OUT' AND m.source_type='SALE'
    ), bins AS (
      SELECT e.stock_location_id,-sum(e.delta) AS qty
      FROM stock_entries e JOIN posted_sale m ON m.id=e.movement_id
      WHERE (e.tenant_id,e.store_id,e.product_id,e.batch_id,e.movement_id)=
        (NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id,sale_id)
        AND m.source_id=line_id AND m.reference_id=sale_order
      GROUP BY e.stock_location_id
      HAVING bool_and(e.delta<0 AND e.disposition='RELEASED')
      UNION ALL SELECT from_bin,NEW.quantity::bigint WHERE moving
    ), layers AS (
      SELECT movement_id, min(stock_location_id) AS stock_location_id,
        min(quantity) AS quantity,min(unit_cost) AS unit_cost
      FROM receipt_cost_layers
      WHERE (tenant_id,store_id,product_id,batch_id)=(NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id)
      GROUP BY movement_id HAVING count(*)=1
    ), transfers AS (
      -- Check both sides and the original completed command. A credit alone
      -- can never turn into a new priced receipt, even after a partial restore.
      SELECT m.id
      FROM inventory_transactions m
      JOIN stock_entries e ON (e.tenant_id,e.store_id,e.product_id,e.movement_id)=
        (m.tenant_id,m.store_id,m.product_id,m.id)
      JOIN checkout_commands c ON (c.tenant_id,c.store_id,c.actor_id,c.kind,c.command_id,c.payload_hash)=
        (m.tenant_id,m.store_id,m.actor_id,m.source_type,m.command_id,m.source_revision)
      WHERE (m.tenant_id,m.store_id,m.product_id,m.batch_id)=
        (NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id)
        AND m.writer_generation=2 AND m.type='LOCATION_TRANSFER' AND m.source_type='STOCK_MOVE'
        AND m.stock_location_id<>m.reference_id AND m.quantity>0 AND m.command_id=m.source_id
        AND c.status='SUCCEEDED' AND c.payload_version=2 AND c.result_version=2 AND c.expected_revision=0
        AND c.order_id IS NULL AND c.result=jsonb_build_object('movementId',m.id,'productId',m.product_id,
          'batchId',m.batch_id,'fromLocationId',m.stock_location_id,'toLocationId',m.reference_id,'quantity',m.quantity)
      GROUP BY m.id
      HAVING count(*)=2 AND bool_and(e.batch_id IS NOT DISTINCT FROM m.batch_id AND e.disposition='RELEASED')
        AND count(*) FILTER (WHERE e.stock_location_id=m.stock_location_id AND e.delta=-m.quantity::bigint)=1
        AND count(*) FILTER (WHERE e.stock_location_id=m.reference_id AND e.delta=m.quantity)=1
    ), entries AS (
      SELECT e.stock_location_id,e.delta,e.movement_id,
        CASE WHEN m.type='LOCATION_TRANSFER' OR m.source_type='STOCK_MOVE' THEN t.id IS NOT NULL ELSE true END AS paired,
        CASE WHEN m.writer_generation=2 AND m.type='IN'
          AND m.source_type IN ('INITIAL_RECEIPT','RECEIPT_DELIVERY')
          AND l.quantity=m.quantity AND m.quantity>=e.delta AND l.unit_cost=m.cost_price_at_receipt
          AND l.stock_location_id IS NOT DISTINCT FROM e.stock_location_id
          AND m.stock_location_id IS NOT DISTINCT FROM e.stock_location_id
          AND m.batch_id=e.batch_id THEN l.unit_cost
        WHEN m.writer_generation=2 AND m.source_type='RETURN_INSPECTION' AND m.type='DISPOSITION_TRANSFER'
          AND r.batch_id=e.batch_id AND r.stock_location_id=e.stock_location_id
          AND a.batch_id=e.batch_id THEN (a.cost_evidence->>'unitCost')::numeric
        WHEN t.id IS NOT NULL AND e.delta>0 AND m.transfer_cost_evidence->>'version'='1'
          AND (m.transfer_cost_evidence->>'unitCost')::numeric*m.quantity=(m.transfer_cost_evidence->>'amount')::numeric
          THEN (m.transfer_cost_evidence->>'unitCost')::numeric END AS unit_cost
      FROM stock_entries e JOIN inventory_transactions m ON m.id=e.movement_id
        AND (m.tenant_id,m.store_id,m.product_id)=(e.tenant_id,e.store_id,e.product_id)
      LEFT JOIN layers l ON l.movement_id=m.id AND e.delta>0
      LEFT JOIN transfers t ON t.id=m.id
      LEFT JOIN physical_returns r ON m.source_type='RETURN_INSPECTION'
        AND (r.tenant_id,r.store_id,r.product_id,r.id)=(m.tenant_id,m.store_id,m.product_id,m.source_revision)
      LEFT JOIN sale_batch_allocations a ON (a.tenant_id,a.store_id,a.product_id,a.id)=
        (r.tenant_id,r.store_id,r.product_id,r.allocation_id)
      WHERE (e.tenant_id,e.store_id,e.product_id,e.batch_id)=
        (NEW.tenant_id,NEW.store_id,NEW.product_id,NEW.batch_id) AND e.disposition='RELEASED'
    ), evidence AS (
      SELECT b.stock_location_id,b.qty,
        CASE WHEN sum(e.delta)>=CASE WHEN moving THEN b.qty ELSE 0 END AND bool_and(e.paired)
          AND bool_and(e.delta<0 OR e.unit_cost IS NOT NULL)
          AND min(e.unit_cost)=max(e.unit_cost) THEN min(e.unit_cost) END AS price,
        jsonb_agg(e.movement_id ORDER BY e.movement_id) FILTER (WHERE e.delta>0) AS sources
      FROM bins b LEFT JOIN entries e ON e.stock_location_id IS NOT DISTINCT FROM b.stock_location_id
      GROUP BY b.stock_location_id,b.qty
    )
    SELECT CASE WHEN NOT moving AND NOT EXISTS (SELECT FROM posted_sale) THEN NULL
      WHEN moving AND count(*)=1 AND sum(qty)=NEW.quantity AND min(price) IS NOT NULL THEN
        jsonb_build_object('version',1,'amount',trim_scale(sum(qty*price))::text,
          'unitCost',trim_scale(min(price))::text,'sourceMovements',jsonb_agg(sources)->0)
      WHEN NOT moving AND sum(qty)=NEW.quantity AND bool_and(price IS NOT NULL) THEN
        jsonb_build_object('version',1,'amount',trim_scale(sum(qty*price))::text,
          'unitCost',CASE WHEN min(price)=max(price) THEN trim_scale(min(price))::text END,
          'bins',jsonb_agg(jsonb_build_object('locationId',stock_location_id,'quantity',qty,
            'unitCost',trim_scale(price)::text,'sourceMovements',sources) ORDER BY stock_location_id))
      ELSE jsonb_build_object('version',1,'reason','COST_UNPROVEN') END FROM evidence
  );
  IF moving THEN NEW.transfer_cost_evidence := proof;
  ELSE NEW.cost_evidence := proof;
  END IF;
  RETURN NEW;
END $$;

-- After assign_store and inventory_writer_gate. posted_movement_history
-- already forbids updates/deletions of movements with an explicit source.
CREATE TRIGGER stock_move_cost BEFORE INSERT ON inventory_transactions
  FOR EACH ROW EXECUTE FUNCTION capture_sale_cost_evidence();
COMMIT;
