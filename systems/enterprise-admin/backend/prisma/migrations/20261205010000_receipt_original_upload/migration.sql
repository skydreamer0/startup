-- Store-owned opaque originals. No business-role assignments or new stock writers.
BEGIN;
CREATE FUNCTION pharmacy_may_upload_original(t text, s text, a text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
 SELECT t=s AND pharmacy_active_scope(t,s) AND a=current_setting('pharmacy.actor',true)
 AND (SELECT count(DISTINCT (p.action,p.resource))=2
   FROM user_roles ur JOIN roles r ON (r.tenant_id,r.id)=(ur.tenant_id,ur.role_id)
   JOIN role_permissions rp ON rp.role_id=r.id JOIN permissions p ON p.id=rp.permission_id
   WHERE ur.tenant_id=t AND ur.user_id=a AND r.deleted_at IS NULL
    AND (p.action,p.resource) IN (('read','products'),('upload','receipt_originals')))
$$;
CREATE POLICY receipt_original_owner_pending ON receipt_original_revisions FOR SELECT USING
 (state='STAGED' AND pharmacy_may_upload_original(tenant_id,store_id,owner_id));
CREATE POLICY receipt_original_reserve ON receipt_original_revisions FOR INSERT WITH CHECK
 (state='STAGED' AND ready_at IS NULL AND pharmacy_may_upload_original(tenant_id,store_id,owner_id));
CREATE POLICY receipt_original_publish ON receipt_original_revisions FOR UPDATE
 USING (state='STAGED' AND pharmacy_may_upload_original(tenant_id,store_id,owner_id))
 WITH CHECK (state='READY' AND ready_at IS NOT NULL AND pharmacy_may_upload_original(tenant_id,store_id,owner_id));
COMMIT;
