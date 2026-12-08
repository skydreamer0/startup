-- An offline database-owner appointment does not propose or activate business rules.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path TO pg_catalog, pg_temp;
SET LOCAL lock_timeout='5s';
SET LOCAL row_security=off;
\getenv recovery_generation PHARMACY_RECOVERY_GENERATION
\getenv recovery_read_grants PHARMACY_RECOVERY_READ_GRANTS
SELECT NOT (:{?recovery_generation} OR :{?recovery_read_grants}) AND
 datdba=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND
 NOT coalesce(starts_with(shobj_description(oid,'pg_database'),'pharmacy-recovery-hold'), false)
 AS owner_setup_allowed FROM pg_database WHERE datname=current_database()
\gset
\if :owner_setup_allowed
\else
DO $$ BEGIN RAISE EXCEPTION 'OWNER_SETUP_BLOCKED'; END $$;
\endif


SELECT set_config('pharmacy.appointment_tenant', :'tenant_id', true) AS appointment_tenant,
 set_config('pharmacy.appointment_store', :'store_id', true) AS appointment_store,
 set_config('pharmacy.appointment_actor', :'actor_id', true) AS appointment_actor,
 set_config('pharmacy.appointment_operation', :'operation_id', true) AS appointment_operation,
 set_config('pharmacy.appointment_before', :'expected_office', true) AS appointment_before,
 set_config('pharmacy.appointment_after', :'new_office', true) AS appointment_after,
 set_config('pharmacy.appointment_reason', :'reason', true) AS appointment_reason
\gset
DO $$
DECLARE
 t text:=current_setting('pharmacy.appointment_tenant'); s text:=current_setting('pharmacy.appointment_store');
 a text:=current_setting('pharmacy.appointment_actor'); op text:=current_setting('pharmacy.appointment_operation');
 bef text:=current_setting('pharmacy.appointment_before'); aft text:=current_setting('pharmacy.appointment_after');
 why text:=current_setting('pharmacy.appointment_reason'); old text; previous record;
BEGIN
 IF t<>s OR EXISTS(SELECT FROM unnest(ARRAY[t,s,a,op]) AS x(v) WHERE v<>v::uuid::text)
 OR bef NOT IN('NONE','OWNER','SUPERVISOR') OR aft NOT IN('NONE','OWNER','SUPERVISOR') OR bef=aft
 OR length(btrim(why)) NOT BETWEEN 1 AND 240 OR why ~ '[[:cntrl:]]' THEN RAISE EXCEPTION 'INVALID_APPOINTMENT'; END IF;
 PERFORM 1 FROM public.tenants t0 JOIN public.stores s0 ON s0.tenant_id=t0.id
 JOIN public.store_memberships m ON m.store_id=s0.id AND m.tenant_id=t0.id
 JOIN public.users u ON u.id=m.user_id AND u.tenant_id=t0.id
 WHERE t0.id=t AND s0.id=s AND NOT t0.has_secondary_stock_scope AND s0.archived_at IS NULL AND m.user_id=a
 AND m.revoked_at IS NULL AND u.status='active' FOR SHARE OF t0,s0,m,u;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACTIVE_STORE_MEMBER_REQUIRED'; END IF;
 -- Serialize office changes with owner proposals / activation / revocation.
 PERFORM pg_advisory_xact_lock(hashtextextended('policy:'||t||':'||s,0));
 SELECT office INTO old FROM public.store_policy_officers WHERE tenant_id=t AND store_id=s AND actor_id=a;
 old:=coalesce(old,'NONE');
 SELECT * INTO previous FROM public.audit_logs WHERE id=op;
 IF FOUND THEN
   IF previous.action='STORE_POLICY_OFFICE_CHANGE' AND previous.tenant_id=t AND previous.store_id=s AND previous.resource_id=a
     AND previous.old_value=bef AND previous.new_value=aft AND previous.reason=why AND old=aft THEN RETURN; END IF;
   RAISE EXCEPTION 'APPOINTMENT_REPLAY_CONFLICT';
 END IF;
 IF old<>bef THEN RAISE EXCEPTION 'APPOINTMENT_STALE'; END IF;
 IF aft='NONE' THEN DELETE FROM public.store_policy_officers WHERE tenant_id=t AND store_id=s AND actor_id=a;
 ELSE INSERT INTO public.store_policy_officers(tenant_id,store_id,actor_id,office,source) VALUES(t,s,a,aft,op)
 ON CONFLICT(tenant_id,store_id,actor_id) DO UPDATE SET office=excluded.office,source=excluded.source;
 END IF;
 INSERT INTO public.audit_logs(id,tenant_id,store_id,command_id,action,resource_type,resource_id,old_value,new_value,reason,user_agent)
 VALUES(op,t,s,op,'STORE_POLICY_OFFICE_CHANGE','StorePolicyOfficer',a,bef,aft,why,'DB owner: '||session_user);
END $$;
COMMIT;
