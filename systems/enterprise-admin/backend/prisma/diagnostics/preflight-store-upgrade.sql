-- #183. Run against an isolated pre-AR-03 v1 database with its migration
-- constraints intact. Each row describes its own mapping. Any BLOCKED row
-- stops the upgrade for the whole copy. No patient, receipt or actor payloads.
WITH mapping(source_table, record_key, tenant_id, target_store_id, blockers) AS (
  SELECT 'tenants', jsonb_build_array(id), id, id,
    ARRAY[CASE WHEN btrim(name) = '' THEN 'PRIMARY_STORE_NAME_EMPTY' END]
  FROM public.tenants
  UNION ALL
  SELECT 'users', jsonb_build_array(id), tenant_id, tenant_id, ARRAY[]::text[]
  FROM public.users
  UNION ALL
  SELECT 'user_roles', jsonb_build_array(ur.user_id, ur.role_id), u.tenant_id, NULL,
    ARRAY[CASE WHEN r.tenant_id <> u.tenant_id THEN 'ROLE_OUTSIDE_USER_TENANT' END]
  FROM public.user_roles ur
  JOIN public.users u ON u.id = ur.user_id
  JOIN public.roles r ON r.id = ur.role_id
  UNION ALL
  SELECT 'shifts', jsonb_build_array(s.id), s.tenant_id, s.tenant_id,
    ARRAY[CASE WHEN u.tenant_id <> s.tenant_id THEN 'STAFF_OUTSIDE_SHIFT_TENANT' END]
  FROM public.shifts s JOIN public.users u ON u.id = s.staff_id
  UNION ALL
  SELECT 'orders', jsonb_build_array(o.id), o.tenant_id, o.tenant_id, ARRAY[
    CASE WHEN c.tenant_id <> o.tenant_id THEN 'CUSTOMER_OUTSIDE_ORDER_TENANT' END,
    CASE WHEN s.tenant_id <> o.tenant_id THEN 'SHIFT_OUTSIDE_ORDER_TENANT' END,
    CASE WHEN u.tenant_id <> o.tenant_id THEN 'STAFF_OUTSIDE_ORDER_TENANT' END]
  FROM public.orders o
  JOIN public.customers c ON c.id = o.customer_id
  LEFT JOIN public.shifts s ON s.id = o.shift_id
  LEFT JOIN public.users u ON u.id = o.sales_staff_id
  UNION ALL
  SELECT 'order_items', jsonb_build_array(i.id), o.tenant_id, o.tenant_id,
    ARRAY[CASE WHEN p.tenant_id <> o.tenant_id THEN 'PRODUCT_OUTSIDE_ORDER_TENANT' END]
  FROM public.order_items i
  JOIN public.orders o ON o.id = i.order_id
  JOIN public.products p ON p.id = i.product_id
  UNION ALL
  SELECT 'order_payments', jsonb_build_array(p.id), p.tenant_id, p.tenant_id,
    ARRAY[CASE WHEN o.tenant_id <> p.tenant_id THEN 'ORDER_OUTSIDE_PAYMENT_TENANT' END]
  FROM public.order_payments p JOIN public.orders o ON o.id = p.order_id
  UNION ALL
  SELECT 'daily_settlements', jsonb_build_array(d.id), d.tenant_id, d.tenant_id,
    ARRAY[CASE WHEN s.tenant_id <> d.tenant_id THEN 'SHIFT_OUTSIDE_SETTLEMENT_TENANT' END]
  FROM public.daily_settlements d JOIN public.shifts s ON s.id = d.shift_id
  UNION ALL
  SELECT 'product_batches', jsonb_build_array(b.id), b.tenant_id, b.tenant_id,
    ARRAY[CASE WHEN p.tenant_id <> b.tenant_id THEN 'PRODUCT_OUTSIDE_BATCH_TENANT' END]
  FROM public.product_batches b JOIN public.products p ON p.id = b.product_id
  UNION ALL
  SELECT 'inventory_transactions', jsonb_build_array(m.id), m.tenant_id, m.tenant_id,
    ARRAY[CASE WHEN p.tenant_id <> m.tenant_id THEN 'PRODUCT_OUTSIDE_MOVEMENT_TENANT' END]
  FROM public.inventory_transactions m JOIN public.products p ON p.id = m.product_id
  UNION ALL
  -- V1 already enforces the compound allocation/batch/movement/order and
  -- command/order keys. Their primary-store derivation adds no ambiguity.
  SELECT 'sale_batch_allocations', jsonb_build_array(id), tenant_id, tenant_id, ARRAY[]::text[]
  FROM public.sale_batch_allocations
  UNION ALL
  SELECT 'checkout_commands', jsonb_build_array(id), tenant_id, tenant_id, ARRAY[]::text[]
  FROM public.checkout_commands
  UNION ALL
  -- The historical audit store remains NULL, even when an actor is known.
  SELECT 'audit_logs', jsonb_build_array(a.id), a.tenant_id, NULL,
    ARRAY[CASE WHEN u.tenant_id <> a.tenant_id THEN 'ACTOR_OUTSIDE_AUDIT_TENANT' END]
  FROM public.audit_logs a LEFT JOIN public.users u ON u.id = a.user_id
), report AS (
  SELECT source_table, record_key, tenant_id, target_store_id, array_remove(blockers, NULL) AS reasons
  FROM mapping
)
SELECT source_table, record_key, tenant_id,
  CASE WHEN cardinality(reasons) = 0 THEN target_store_id END AS target_store_id,
  CASE WHEN cardinality(reasons) > 0 THEN 'BLOCKED'
       WHEN source_table = 'audit_logs' THEN 'UNKNOWN_STORE'
       WHEN source_table = 'user_roles' THEN 'TENANT_ONLY'
       ELSE 'PRIMARY_STORE' END AS mapping_status,
  reasons
FROM report
ORDER BY source_table COLLATE "C", record_key;
