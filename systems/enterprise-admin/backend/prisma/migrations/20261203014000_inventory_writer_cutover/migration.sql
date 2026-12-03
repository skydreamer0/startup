BEGIN;
-- Empty until the migration owner verifies a quiesced cutover. Existing, labelled
-- source facts remain distinguishable from new V1 transactions with no ledger.
CREATE TABLE inventory_writer_cutover (
  generation integer PRIMARY KEY CHECK (generation=2),
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE inventory_transactions ADD COLUMN writer_generation integer NOT NULL DEFAULT 0;
ALTER TABLE inventory_transactions ALTER COLUMN writer_generation SET DEFAULT 1;
CREATE FUNCTION require_inventory_writer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE is_v2 boolean := coalesce(current_setting('pharmacy.ledger_writer', true),'')='2';
BEGIN
  IF TG_TABLE_NAME='products' THEN
    IF TG_OP='INSERT' AND NEW.stock_quantity=0 THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' AND NEW.stock_quantity=OLD.stock_quantity THEN RETURN NEW; END IF;
  END IF;
  IF TG_TABLE_NAME='product_batches' AND TG_OP='UPDATE' THEN
    IF NEW.quantity=OLD.quantity AND NEW.status=OLD.status THEN RETURN NEW; END IF;
  END IF;
  IF NOT is_v2 AND EXISTS (SELECT FROM inventory_writer_cutover WHERE generation=2) THEN
    RAISE EXCEPTION 'legacy stock writer is disabled' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='inventory_transactions' THEN NEW.writer_generation := CASE WHEN is_v2 THEN 2 ELSE 1 END; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_writer_gate BEFORE INSERT ON inventory_transactions FOR EACH ROW EXECUTE FUNCTION require_inventory_writer();
CREATE TRIGGER product_writer_gate BEFORE INSERT OR UPDATE OF stock_quantity ON products FOR EACH ROW EXECUTE FUNCTION require_inventory_writer();
CREATE TRIGGER batch_writer_gate BEFORE INSERT OR UPDATE OF quantity,status ON product_batches FOR EACH ROW EXECUTE FUNCTION require_inventory_writer();
COMMIT;
