BEGIN;

-- Existing v2 commands keep NULL. No dates, receipts or audit rows are
-- synthesized. Only new package commands carry proof format 1. The public
-- request stays v2 and its immutable JSON receipt remains result version 1.
ALTER TABLE checkout_commands ADD COLUMN package_proof_version smallint;
ALTER TABLE checkout_commands ADD CONSTRAINT package_proof_scope CHECK (
  package_proof_version IS NULL OR
  (package_proof_version = 1 AND kind = 'POS_CHECKOUT' AND payload_version IS NOT DISTINCT FROM 2)
);

CREATE FUNCTION guard_package_proof_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'POS_CHECKOUT' AND NEW.payload_version = 2 AND NEW.package_proof_version IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'Package command requires a versioned line proof' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.package_proof_version IS DISTINCT FROM OLD.package_proof_version
     OR ((NEW.kind = 'POS_CHECKOUT' AND NEW.payload_version IS NOT DISTINCT FROM 2)
      IS DISTINCT FROM (OLD.kind = 'POS_CHECKOUT' AND OLD.payload_version IS NOT DISTINCT FROM 2)) THEN
    RAISE EXCEPTION 'Cannot change package command proof generation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER package_proof_generation
  BEFORE INSERT OR UPDATE OF kind, payload_version, package_proof_version ON checkout_commands
  FOR EACH ROW EXECUTE FUNCTION guard_package_proof_version();

COMMIT;
