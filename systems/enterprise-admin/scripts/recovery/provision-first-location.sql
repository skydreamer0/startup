-- Owner-only, offline onboarding after the existing store provisioner and migrations.
-- No runtime grant, policy enablement, receipt, price, or inventory balance is created.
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

SELECT set_config('pharmacy.setup_tenant', :'tenant_id', true) AS setup_tenant,
       set_config('pharmacy.setup_store', :'store_id', true) AS setup_store,
       set_config('pharmacy.setup_location', :'location_id', true) AS setup_location,
       set_config('pharmacy.setup_code', :'location_code', true) AS setup_code,
       set_config('pharmacy.setup_name', :'location_name', true) AS setup_name
\gset
LOCK TABLE public.stock_locations IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE
 t text:=current_setting('pharmacy.setup_tenant'); s text:=current_setting('pharmacy.setup_store');
 i text:=current_setting('pharmacy.setup_location'); c text:=current_setting('pharmacy.setup_code'); n text:=current_setting('pharmacy.setup_name');
 count_rows bigint;
BEGIN
 IF EXISTS (SELECT FROM unnest(ARRAY[t,s,i,c,n]) AS x(value) WHERE btrim(value)='' OR btrim(value)<>value
     OR length(value)>256 OR value ~ '[[:cntrl:]]') OR t<>s OR i !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
   RAISE EXCEPTION 'EXPLICIT_PRIMARY_STORE_AND_LOCATION_REQUIRED';
 END IF;
 PERFORM 1 FROM public.tenants JOIN public.stores ON stores.tenant_id=tenants.id
   WHERE tenants.id=t AND NOT tenants.has_secondary_stock_scope AND stores.id=s AND stores.archived_at IS NULL
   FOR UPDATE OF tenants,stores;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACTIVE_SINGLE_PRIMARY_STORE_REQUIRED'; END IF;
 SELECT count(*) INTO count_rows FROM public.stock_locations WHERE tenant_id=t AND store_id=s;
 IF count_rows=0 THEN
   INSERT INTO public.stock_locations(id,tenant_id,store_id,code,name) VALUES(i,t,s,c,n);
 ELSIF count_rows<>1 OR NOT EXISTS (SELECT FROM public.stock_locations WHERE tenant_id=t AND store_id=s
           AND id=i AND code=c AND name=n AND archived_at IS NULL) THEN
   RAISE EXCEPTION 'FIRST_LOCATION_ALREADY_CONFIGURED_DIFFERENTLY';
 END IF;
 -- The existing POS fallback resolves (tenant_id, phone='WALK_IN'), not a global guest.
 -- Provision just that non-person record; never run the broad demo seed/known-password setup.
 INSERT INTO public.customers(id,tenant_id,phone,name,updated_at)
   VALUES(gen_random_uuid()::text,t,'WALK_IN','散客',current_timestamp)
   ON CONFLICT (phone,tenant_id) DO NOTHING;
 PERFORM 1 FROM public.customers WHERE tenant_id=t AND phone='WALK_IN' AND name='散客'
   AND line_uid IS NULL AND line_user_id IS NULL AND gender IS NULL AND birthday IS NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'WALK_IN_IDENTITY_CONFLICT'; END IF;
END $$;
COMMIT;
