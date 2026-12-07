BEGIN;
-- An atomic full refund shares one durable parent command across all of its lines.
-- Original idempotency is still enforced per tenant by the command receipt transaction.
ALTER TABLE refund_facts ADD CONSTRAINT refund_facts_command_line_key UNIQUE(tenant_id,command_id,order_item_id);
ALTER TABLE refund_facts DROP CONSTRAINT refund_facts_tenant_id_command_id_key;
COMMIT;
