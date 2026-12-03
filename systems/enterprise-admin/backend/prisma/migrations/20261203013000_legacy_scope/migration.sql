BEGIN;
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['orders','order_items','order_payments','product_batches','inventory_transactions',
    'sale_batch_allocations','shifts','daily_settlements','checkout_commands'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('CREATE POLICY active_store_scope ON %I USING (pharmacy_active_scope(tenant_id, store_id)) WITH CHECK (pharmacy_active_scope(tenant_id, store_id))', table_name);
  END LOOP;
END $$;
-- Existing role edits are audited in the same transaction. Logs never record token/PIN or customer payload.
ALTER TABLE audit_logs ADD COLUMN store_id text, ADD COLUMN reason text, ADD COLUMN command_id text;
ALTER TABLE audit_logs ADD FOREIGN KEY (store_id, tenant_id) REFERENCES stores (id, tenant_id) ON DELETE RESTRICT;
ALTER TABLE audit_logs ADD FOREIGN KEY (user_id, tenant_id) REFERENCES users (id, tenant_id) ON DELETE RESTRICT;
COMMIT;
