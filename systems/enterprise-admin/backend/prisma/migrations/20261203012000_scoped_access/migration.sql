BEGIN;
-- Historical V1 batch receipts have a real cost amount and an unknown bin.
ALTER TABLE receipt_cost_layers ALTER COLUMN stock_location_id DROP NOT NULL;

ALTER TABLE inventory_transactions DROP CONSTRAINT inventory_transactions_receipt_check;
ALTER TABLE inventory_transactions ADD CONSTRAINT inventory_transactions_receipt_check CHECK (
  batch_id IS NULL OR (type='IN' AND quantity > 0 AND cost_price_at_receipt >= 0 AND cost_price_at_receipt IS NOT NULL)
  OR (source_type IS NOT NULL AND type <> 'IN' AND cost_price_at_receipt IS NULL)
);
CREATE INDEX orders_store_business_date_idx ON orders (tenant_id, store_id, business_date);
CREATE INDEX order_payments_store_order_idx ON order_payments (tenant_id, store_id, order_id);

-- Preserve the observed balance as a cutover opening, never as a prior receipt.
-- The two IDs are deliberately new; the source is the migrated lot with its original ID.
WITH observations AS (
  INSERT INTO inventory_transactions (id, tenant_id, store_id, product_id, batch_id, type, quantity,
    reference_id, source_type, source_id, reason)
  SELECT gen_random_uuid()::text, tenant_id, store_id, product_id, batch_id, 'OPENING', quantity,
    batch_id, 'LEGACY_OPENING', batch_id, 'Observed lot balance at store migration'
  FROM stock_balances WHERE stock_location_id IS NULL AND quantity > 0
  RETURNING id, tenant_id, store_id, product_id, batch_id, quantity
)
INSERT INTO stock_entries (id, tenant_id, store_id, product_id, batch_id, disposition, delta, movement_id)
SELECT gen_random_uuid()::text, o.tenant_id, o.store_id, o.product_id, o.batch_id, b.status, o.quantity, o.id
FROM observations o JOIN product_batches b ON b.id=o.batch_id;

CREATE TRIGGER posted_movement_history BEFORE UPDATE OR DELETE ON inventory_transactions
  FOR EACH ROW WHEN (OLD.source_type IS NOT NULL) EXECUTE FUNCTION reject_posted_fact_mutation();

-- The bootstrap triggers provision only the primary store/membership computed from NEW.
-- Runtime roles have no independent write grant on the organization tables.
ALTER FUNCTION provision_primary_store() SECURITY DEFINER;
ALTER FUNCTION provision_primary_store() SET search_path FROM CURRENT;
ALTER FUNCTION provision_primary_membership() SECURITY DEFINER;
ALTER FUNCTION provision_primary_membership() SET search_path FROM CURRENT;
REVOKE ALL ON FUNCTION provision_primary_store(), provision_primary_membership() FROM PUBLIC;

CREATE FUNCTION pharmacy_scope_matches(t text, s text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT t = nullif(current_setting('pharmacy.tenant', true), '')
     AND s = nullif(current_setting('pharmacy.store', true), '')
     AND nullif(current_setting('pharmacy.actor', true), '') IS NOT NULL
$$;

ALTER TABLE stores ENABLE ROW LEVEL SECURITY;
CREATE POLICY selected_store ON stores USING (pharmacy_scope_matches(tenant_id, id));
ALTER TABLE store_memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_membership ON store_memberships USING (
  pharmacy_scope_matches(tenant_id, store_id) AND user_id = current_setting('pharmacy.actor', true)
);

CREATE FUNCTION pharmacy_active_scope(t text, s text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT pharmacy_scope_matches(t, s) AND EXISTS (
    SELECT 1 FROM store_memberships m JOIN stores st ON (st.tenant_id, st.id)=(m.tenant_id, m.store_id)
    JOIN users u ON (u.id, u.tenant_id)=(m.user_id, m.tenant_id)
    WHERE m.tenant_id=t AND m.store_id=s AND m.user_id=current_setting('pharmacy.actor', true)
      AND u.deleted_at IS NULL AND u.status='active' AND m.revoked_at IS NULL AND st.archived_at IS NULL
  )
$$;
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['stock_locations','terminals','purchase_lines','stock_balances','stock_entries',
    'receipt_approvals','receipt_deliveries','receipt_cost_layers','physical_returns','refund_facts','store_day_closes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('CREATE POLICY active_store_scope ON %I USING (pharmacy_active_scope(tenant_id, store_id)) WITH CHECK (pharmacy_active_scope(tenant_id, store_id))', table_name);
  END LOOP;
END $$;
COMMIT;
