BEGIN;
-- Appointments are separate from editable application RBAC. No automatic grant
-- to SUPER_ADMIN, database owner, migration author, or the first account.
CREATE TABLE store_policy_officers (
 tenant_id text NOT NULL, store_id text NOT NULL, actor_id text NOT NULL,
 office text NOT NULL CHECK (office IN ('OWNER','SUPERVISOR')), source text NOT NULL CHECK(length(btrim(source))>0),
 PRIMARY KEY (tenant_id,store_id,actor_id),
 FOREIGN KEY (tenant_id,store_id,actor_id) REFERENCES store_memberships(tenant_id,store_id,user_id)
);
ALTER TABLE store_policy_officers ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_office ON store_policy_officers FOR SELECT USING (
 pharmacy_active_scope(tenant_id,store_id) AND actor_id=current_setting('pharmacy.actor',true));
CREATE TABLE store_policy_events (
 tenant_id text NOT NULL, store_id text NOT NULL, revision integer NOT NULL CHECK(revision>0),
 id text NOT NULL, actor_id text NOT NULL, kind text NOT NULL CHECK(kind IN ('PROPOSE','ACTIVATE','REVOKE')),
 proposal_id text, rules jsonb, reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 300),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,store_id,revision), UNIQUE(tenant_id,store_id,id),
 FOREIGN KEY(tenant_id,store_id,actor_id) REFERENCES store_memberships(tenant_id,store_id,user_id),
 FOREIGN KEY(tenant_id,store_id,proposal_id) REFERENCES store_policy_events(tenant_id,store_id,id),
 CHECK ((kind='PROPOSE' AND rules IS NOT NULL AND jsonb_typeof(rules)='object' AND proposal_id IS NULL)
 OR (kind IN ('ACTIVATE','REVOKE') AND rules IS NULL AND proposal_id IS NOT NULL))
);
ALTER TABLE store_policy_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_policy_events FORCE ROW LEVEL SECURITY;
CREATE POLICY read_policy ON store_policy_events FOR SELECT USING (pharmacy_active_scope(tenant_id,store_id));
CREATE POLICY append_policy ON store_policy_events FOR INSERT WITH CHECK (
 pharmacy_active_scope(tenant_id,store_id) AND actor_id=current_setting('pharmacy.actor',true)
 AND EXISTS(SELECT FROM store_policy_officers o WHERE (o.tenant_id,o.store_id,o.actor_id)=
 (store_policy_events.tenant_id,store_policy_events.store_id,store_policy_events.actor_id)
 AND (kind='PROPOSE' OR o.office='OWNER')));
CREATE TRIGGER immutable_policy_history BEFORE UPDATE OR DELETE ON store_policy_events
 FOR EACH ROW EXECUTE FUNCTION reject_posted_fact_mutation();
COMMIT;
