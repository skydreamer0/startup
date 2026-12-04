-- AR-14 read-only original linkage; no upload, publication or deletion path.
-- A draft revision retains its existing owner. V1 draft ownership is tied
-- to the canonical primary store until drafts carry an explicit store ID.
BEGIN;
CREATE TABLE receipt_original_revisions (
  id uuid PRIMARY KEY CHECK (id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  tenant_id text NOT NULL,
  store_id text NOT NULL,
  owner_id text NOT NULL,
  draft_id uuid NOT NULL,
  draft_revision integer NOT NULL CHECK (draft_revision > 0),
  state text NOT NULL DEFAULT 'STAGED' CHECK (state IN ('STAGED', 'READY')),
  sha256 text NOT NULL CHECK (length(sha256) = 64 AND sha256 ~ '^[0-9a-f]{64}$'),
  byte_length integer NOT NULL CHECK (byte_length BETWEEN 1 AND 8388608),
  media_type text NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg')),
  created_at timestamptz(3) NOT NULL DEFAULT current_timestamp,
  ready_at timestamptz(3),
  CONSTRAINT receipt_original_primary_store CHECK (store_id = tenant_id),
  CONSTRAINT receipt_original_ready_timestamp CHECK ((state = 'READY') = (ready_at IS NOT NULL)),
  CONSTRAINT receipt_original_draft_owner FOREIGN KEY (draft_id, tenant_id, owner_id)
    REFERENCES receiving_drafts (id, tenant_id, owner_id) ON DELETE RESTRICT,
  CONSTRAINT receipt_original_draft_snapshot FOREIGN KEY (draft_id, draft_revision)
    REFERENCES receiving_draft_revisions (draft_id, revision) ON DELETE RESTRICT,
  CONSTRAINT receipt_original_store_scope FOREIGN KEY (store_id, tenant_id)
    REFERENCES stores (id, tenant_id) ON DELETE RESTRICT
);
CREATE INDEX receipt_original_revision_scope_idx ON receipt_original_revisions
  (tenant_id, store_id, owner_id, draft_id, draft_revision);

ALTER TABLE receipt_original_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_original_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_original_owner_read ON receipt_original_revisions FOR SELECT USING (
  state = 'READY'
  AND pharmacy_active_scope(tenant_id, store_id)
  AND owner_id = current_setting('pharmacy.actor', true)
);

-- Catalog-only registration: membership in any existing role does not authorize
-- a download. Do not add to the default permissions seeded into roles.
INSERT INTO permissions (id, action, resource, description, updated_at)
VALUES (gen_random_uuid()::text, 'read', 'receipt_originals', 'Read own receipt original at an exact draft revision', now())
ON CONFLICT (action, resource) DO NOTHING;
-- The existing runtime SELECT grant is applied at bootstrap. No write policy.
COMMIT;
