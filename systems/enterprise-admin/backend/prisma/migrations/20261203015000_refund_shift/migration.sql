-- Refunds already recorded retain unknown shift attribution.
ALTER TABLE refund_facts ADD COLUMN shift_id text;
ALTER TABLE refund_facts ADD FOREIGN KEY (shift_id, store_id, tenant_id) REFERENCES shifts (id, store_id, tenant_id) ON DELETE RESTRICT;
CREATE INDEX refund_facts_store_shift_idx ON refund_facts (tenant_id, store_id, shift_id);
