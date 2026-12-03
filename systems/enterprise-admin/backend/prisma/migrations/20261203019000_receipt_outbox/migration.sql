BEGIN;
-- The receipt is immutable. No historic events are reconstructed and no user text,
-- monetary payload, attachment or OCR data is copied to the outbox.
ALTER TABLE receipt_deliveries ADD CONSTRAINT receipt_delivery_scoped_key UNIQUE (id, store_id, tenant_id);
CREATE TABLE receipt_posted_events (
  event_id text PRIMARY KEY, tenant_id text NOT NULL, store_id text NOT NULL, command_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT current_timestamp,
  state text NOT NULL DEFAULT 'READY', fence integer NOT NULL DEFAULT 0 CHECK (fence BETWEEN 0 AND 5),
  lease_owner text, lease_until timestamptz(3),
  CHECK ((state='READY' AND fence=0 AND lease_owner IS NULL AND lease_until IS NULL)
      OR (state='RUNNING' AND fence>0 AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
      OR (state IN ('DONE','DEAD') AND fence>0 AND lease_owner IS NULL AND lease_until IS NULL)),
  CONSTRAINT receipt_event_scoped_key UNIQUE (event_id,store_id,tenant_id),
  FOREIGN KEY (event_id,store_id,tenant_id) REFERENCES receipt_deliveries (id,store_id,tenant_id) ON DELETE RESTRICT
);
CREATE INDEX receipt_event_poll_idx ON receipt_posted_events(tenant_id,store_id,occurred_at,event_id)
 WHERE state IN ('READY','RUNNING');
CREATE TABLE receipt_posted_index (
  event_id text PRIMARY KEY, tenant_id text NOT NULL, store_id text NOT NULL,
  indexed_at timestamptz(3) NOT NULL DEFAULT current_timestamp,
  FOREIGN KEY (event_id,store_id,tenant_id) REFERENCES receipt_posted_events (event_id,store_id,tenant_id) ON DELETE RESTRICT
);
CREATE INDEX receipt_posted_index_scope_idx ON receipt_posted_index(tenant_id,store_id,indexed_at);
ALTER TABLE receipt_posted_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_posted_events FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_event_scope ON receipt_posted_events USING (pharmacy_active_scope(tenant_id,store_id))
 WITH CHECK (pharmacy_active_scope(tenant_id,store_id));
ALTER TABLE receipt_posted_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_posted_index FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_index_scope ON receipt_posted_index USING (pharmacy_active_scope(tenant_id,store_id))
 WITH CHECK (pharmacy_active_scope(tenant_id,store_id));
COMMIT;
