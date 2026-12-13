// Exact public schema covered by current-checkout native acceptance. The
// writer cutover is intentionally SQL-only and must be empty in these fixtures.
export const rawTables = Object.freeze([
  'accounting_sync_logs', 'audit_logs', 'checkout_commands', 'customer_tags',
  'customers', 'daily_settlements', 'expenses', 'interactions',
  'inventory_transactions', 'inventory_writer_cutover', 'message_broadcasts', 'order_items',
  'order_number_counters', 'order_payments', 'orders', 'permissions',
  'physical_returns', 'product_batch_changes', 'product_batches', 'product_categories',
  'product_package_identifiers', 'product_package_revisions', 'product_packages', 'products',
  'purchase_lines', 'receipt_approvals', 'receipt_cost_layers', 'receipt_deliveries',
  'receipt_device_intents', 'receipt_ocr_jobs', 'receipt_ocr_proposals',
  'receipt_original_revisions', 'receipt_posted_events', 'receipt_posted_index',
  'receiving_draft_revisions', 'receiving_drafts', 'refund_facts', 'role_permissions',
  'roles', 'sale_batch_allocations', 'shifts', 'stock_balances',
  'stock_entries', 'stock_locations', 'stock_reservation_events', 'stock_reservations',
  'store_day_closes', 'store_memberships',
  'store_policy_events', 'store_policy_officers', 'stores', 'suppliers', 'tags', 'tenants',
  'terminals', 'user_roles', 'users',
]);
