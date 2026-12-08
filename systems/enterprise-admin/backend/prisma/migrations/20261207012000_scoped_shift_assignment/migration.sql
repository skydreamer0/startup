BEGIN;
-- One protected predicate for a personal, same-store shift assignment. The actor,
-- tenant and store come from the request transaction, never from lookup arguments.
-- Other operators cannot SELECT, enumerate or update the membership rows.
-- At migration time only, bind all object names to the owner-controlled schema.
-- No dynamically constructed SQL or caller-controlled search path is used at runtime.
DO $install$ BEGIN
EXECUTE format($ddl$
CREATE FUNCTION %1$I.pharmacy_may_open_colleague_shift(target_actor text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,%1$I,pg_temp AS $fn$
DECLARE t text:=nullif(current_setting('pharmacy.tenant',true),'');
        s text:=nullif(current_setting('pharmacy.store',true),'');
        a text:=nullif(current_setting('pharmacy.actor',true),'');
BEGIN
  IF t IS NULL OR s IS NULL OR a IS NULL OR target_actor IS NULL OR a=target_actor
    OR NOT %1$I.pharmacy_active_scope(t,s)
    OR coalesce((SELECT kind FROM %1$I.store_policy_events e WHERE e.tenant_id=t AND e.store_id=s
                 AND e.kind IN ('ACTIVATE','REVOKE') ORDER BY e.revision DESC LIMIT 1),'')<>'ACTIVATE'
    OR NOT EXISTS(SELECT FROM %1$I.store_policy_officers o WHERE (o.tenant_id,o.store_id,o.actor_id)=(t,s,a))
    OR NOT EXISTS(SELECT FROM %1$I.user_roles ur JOIN %1$I.roles r ON (r.tenant_id,r.id)=(ur.tenant_id,ur.role_id)
      JOIN %1$I.role_permissions rp ON rp.role_id=r.id JOIN %1$I.permissions p ON p.id=rp.permission_id
      WHERE ur.tenant_id=t AND ur.user_id=a AND r.deleted_at IS NULL AND p.action='manage' AND p.resource='shifts')
  THEN RETURN false; END IF;
  -- Preserve membership through the surrounding shift insert; suspension/revocation waits its turn.
  PERFORM 1 FROM %1$I.store_memberships m JOIN %1$I.users u ON (u.tenant_id,u.id)=(m.tenant_id,m.user_id)
   WHERE (m.tenant_id,m.store_id,m.user_id)=(t,s,target_actor) AND m.revoked_at IS NULL
   AND u.status='active' AND u.deleted_at IS NULL FOR SHARE OF m;
  RETURN FOUND;
END $fn$
$ddl$,current_schema());
END $install$;
REVOKE ALL ON FUNCTION pharmacy_may_open_colleague_shift(text) FROM PUBLIC;
COMMIT;
