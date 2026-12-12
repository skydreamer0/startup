BEGIN;

-- A scheduled operation stores references, never an image or an OCR command.
-- Postgres 15 NULLS NOT DISTINCT makes even the first request idempotent.
CREATE TABLE receipt_ocr_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL, store_id text NOT NULL, owner_id text NOT NULL,
  asset_id uuid NOT NULL REFERENCES receipt_original_revisions (id) ON DELETE RESTRICT,
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  engine text NOT NULL DEFAULT 'apple-vision:3/review:v1' CHECK (engine='apple-vision:3/review:v1'),
  page integer NOT NULL DEFAULT 1 CHECK (page=1),
  predecessor uuid,
  created_at timestamptz(3) NOT NULL DEFAULT current_timestamp,
  available_at timestamptz(3) NOT NULL DEFAULT current_timestamp,
  state text NOT NULL DEFAULT 'READY',
  fence integer NOT NULL DEFAULT 0 CHECK (fence BETWEEN 0 AND 3),
  lease_owner uuid, claimed_at timestamptz(3), lease_until timestamptz(3),
  last_error text CHECK (last_error IN ('TIMEOUT','SOURCE_UNAVAILABLE','ENGINE_FAILURE','LEASE_EXPIRED')),
  UNIQUE (asset_id,id),
  UNIQUE NULLS NOT DISTINCT (asset_id,predecessor),
  FOREIGN KEY (asset_id,predecessor) REFERENCES receipt_ocr_jobs (asset_id,id) ON DELETE RESTRICT,
  CHECK (predecessor IS DISTINCT FROM id),
  CHECK ((state IN ('RUNNING','CANCELLING') AND fence>0 AND lease_owner IS NOT NULL
          AND claimed_at IS NOT NULL AND lease_until IS NOT NULL AND lease_until>claimed_at
          AND lease_until<=claimed_at+interval '30 seconds')
      OR (state IN ('READY','CANCELLED','STALE','DEAD','DONE')
          AND lease_owner IS NULL AND claimed_at IS NULL AND lease_until IS NULL)),
  CHECK (state<>'DONE' OR (fence>0 AND last_error IS NULL)),
  CHECK (state<>'DEAD' OR (fence=3 AND last_error IS NOT NULL)),
  -- Only one active OCR lease per database. Cancellation keeps the slot until
  -- the child exits or the lease expires. No transaction spans recognition.
  EXCLUDE USING gist (tstzrange(claimed_at,lease_until,'[)') WITH &&)
    WHERE (state IN ('RUNNING','CANCELLING'))
);
CREATE INDEX receipt_ocr_poll_idx ON receipt_ocr_jobs(tenant_id,store_id,owner_id,available_at,id)
  WHERE state IN ('READY','RUNNING','CANCELLING');

ALTER TABLE receipt_ocr_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_ocr_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_ocr_owner ON receipt_ocr_jobs USING (
  pharmacy_active_scope(tenant_id,store_id) AND owner_id=current_setting('pharmacy.actor',true)
  AND (SELECT count(DISTINCT (p.action,p.resource))=2
    FROM user_roles ur JOIN roles r ON (r.tenant_id,r.id)=(ur.tenant_id,ur.role_id)
    JOIN role_permissions rp ON rp.role_id=r.id JOIN permissions p ON p.id=rp.permission_id
    WHERE ur.tenant_id=receipt_ocr_jobs.tenant_id AND ur.user_id=receipt_ocr_jobs.owner_id AND r.deleted_at IS NULL
      AND (p.action,p.resource) IN (('read','products'),('read','receipt_originals')))
  AND EXISTS (
    SELECT 1 FROM receipt_original_revisions o
    WHERE (o.id,o.tenant_id,o.store_id,o.owner_id,o.sha256)=
      (asset_id,receipt_ocr_jobs.tenant_id,receipt_ocr_jobs.store_id,receipt_ocr_jobs.owner_id,source_sha256)
      AND o.state='READY' AND o.media_type='image/png'
  )
);

-- A proposal is an immutable, private derivative, not a reviewed draft.
CREATE TABLE receipt_ocr_proposals (
  job_id uuid PRIMARY KEY REFERENCES receipt_ocr_jobs (id) ON DELETE RESTRICT,
  created_at timestamptz(3) NOT NULL DEFAULT current_timestamp,
  binary_sha256 text NOT NULL CHECK (binary_sha256 ~ '^[0-9a-f]{64}$'),
  proposal jsonb NOT NULL CHECK (
    octet_length(proposal::text)<=262144 AND
    proposal @> '{"schema":"receipt-ocr-review/v1","reviewRequired":true,"engine":"apple-vision","engineRevision":3}'::jsonb
  )
);
ALTER TABLE receipt_ocr_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_ocr_proposals FORCE ROW LEVEL SECURITY;
CREATE POLICY proposal_read ON receipt_ocr_proposals FOR SELECT USING
  (EXISTS (SELECT 1 FROM receipt_ocr_jobs j WHERE j.id=job_id AND j.state='DONE'));
CREATE POLICY proposal_insert ON receipt_ocr_proposals FOR INSERT WITH CHECK
  (EXISTS (SELECT 1 FROM receipt_ocr_jobs j JOIN receipt_original_revisions o ON o.id=j.asset_id
    WHERE j.id=job_id AND j.state='RUNNING' AND o.draft_id::text=(proposal #>> '{binding,draftId}')
    AND o.draft_revision::text=(proposal #>> '{binding,revision}')
    AND j.lease_until>clock_timestamp() AND j.asset_id::text=(proposal #>> '{binding,assetId}')
    AND j.source_sha256=(proposal #>> '{binding,sha256}')));

-- This internal handoff has no equipment driver and no printer payload. A lost
-- acknowledgement must never be treated as permission for another dispatch.
CREATE TABLE receipt_device_intents (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL, store_id text NOT NULL, owner_id text NOT NULL,
  order_id text NOT NULL, device_id uuid NOT NULL,
  document_version text NOT NULL DEFAULT 'pos-receipt/v1' CHECK (document_version='pos-receipt/v1'),
  document_sha256 text NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz(3) NOT NULL DEFAULT current_timestamp,
  state text NOT NULL DEFAULT 'READY' CHECK (state IN ('READY','CANCELLED','UNKNOWN','ACCEPTED_UNVERIFIED')),
  FOREIGN KEY (order_id,store_id,tenant_id) REFERENCES orders (id,store_id,tenant_id) ON DELETE RESTRICT,
  FOREIGN KEY (owner_id,tenant_id) REFERENCES users (id,tenant_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX receipt_device_single_dispatch ON receipt_device_intents(tenant_id,store_id,order_id)
  WHERE state<>'CANCELLED';
ALTER TABLE receipt_device_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_device_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_device_owner ON receipt_device_intents USING
  (pharmacy_active_scope(tenant_id,store_id) AND owner_id=current_setting('pharmacy.actor',true)
    AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON (r.tenant_id,r.id)=(ur.tenant_id,ur.role_id)
      JOIN role_permissions rp ON rp.role_id=r.id JOIN permissions p ON p.id=rp.permission_id
      WHERE ur.tenant_id=receipt_device_intents.tenant_id AND ur.user_id=receipt_device_intents.owner_id
        AND r.deleted_at IS NULL AND (p.action,p.resource)=('manage','pos')));

-- Even a stale runtime process cannot move UNKNOWN back into its dispatch queue.
CREATE FUNCTION guard_receipt_device_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.state='READY' AND NEW.state IN ('UNKNOWN','CANCELLED'))
    OR (OLD.state='UNKNOWN' AND NEW.state='ACCEPTED_UNVERIFIED') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'TERMINAL_PRINT_INTENT';
END $$;
CREATE TRIGGER guard_device_transition BEFORE UPDATE ON receipt_device_intents
  FOR EACH ROW EXECUTE FUNCTION guard_receipt_device_intent();

CREATE FUNCTION guard_receipt_ocr_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state IN ('DONE','CANCELLED','DEAD','STALE')
    OR (OLD.state='READY' AND NEW.state NOT IN ('READY','RUNNING','CANCELLED','STALE'))
    OR (OLD.state='CANCELLING' AND NEW.state<>'CANCELLED')
    OR NEW.fence NOT BETWEEN OLD.fence AND OLD.fence+1
    OR (NEW.state='RUNNING' AND NEW.lease_owner IS DISTINCT FROM OLD.lease_owner
        AND (NEW.fence<>OLD.fence+1 OR OLD.lease_until>clock_timestamp())) THEN
    RAISE EXCEPTION 'INVALID_OCR_JOB_TRANSITION';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_ocr_transition BEFORE UPDATE ON receipt_ocr_jobs
  FOR EACH ROW EXECUTE FUNCTION guard_receipt_ocr_job();

COMMIT;
