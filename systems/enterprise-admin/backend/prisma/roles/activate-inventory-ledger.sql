-- Owner-only, after all old API/worker writers have drained. Run with psql -v ON_ERROR_STOP=1.
BEGIN;
-- Reconciliation requires the full ledger, including every tenant and store.
SET LOCAL row_security = off;
LOCK TABLE products, product_batches, inventory_transactions, stock_entries, stock_balances, inventory_writer_cutover
  IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM inventory_transactions WHERE writer_generation=1) THEN
    RAISE EXCEPTION 'untracked post-baseline V1 movements require reconciliation';
  END IF;
  IF EXISTS (
    SELECT FROM product_batches pb LEFT JOIN (
      SELECT tenant_id, store_id, product_id, batch_id, sum(quantity) AS qty FROM stock_balances
      GROUP BY tenant_id, store_id, product_id, batch_id
    ) b ON (b.tenant_id,b.store_id,b.product_id,b.batch_id)=(pb.tenant_id,pb.store_id,pb.product_id,pb.id)
    WHERE coalesce(b.qty,0)<>pb.quantity
  ) OR EXISTS (
    SELECT FROM products p LEFT JOIN (
      SELECT tenant_id,product_id,sum(quantity) AS qty FROM stock_balances GROUP BY tenant_id,product_id
    ) b ON (b.tenant_id,b.product_id)=(p.tenant_id,p.id) WHERE p.stock_quantity<>coalesce(b.qty,0)
  ) OR EXISTS (
    SELECT FROM (
      SELECT tenant_id, store_id, stock_location_id, product_id, batch_id, disposition, delta AS qty FROM stock_entries
      UNION ALL SELECT tenant_id, store_id, stock_location_id, product_id, batch_id, disposition, -quantity FROM stock_balances
    ) totals GROUP BY tenant_id,store_id,stock_location_id,product_id,batch_id,disposition HAVING sum(qty)<>0
  ) THEN RAISE EXCEPTION 'inventory projection or opening is unresolved'; END IF;
END $$;
INSERT INTO inventory_writer_cutover (generation) VALUES (2) ON CONFLICT DO NOTHING;
COMMIT;
