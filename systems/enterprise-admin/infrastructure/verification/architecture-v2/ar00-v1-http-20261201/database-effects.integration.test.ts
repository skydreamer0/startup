import { afterAll, describe, expect, it } from 'vitest';
import { basePrisma as db } from '../lib/prisma';

if (!process.env.AR00_OWNED_DATABASE_URL || process.env.AR00_OWNED_DATABASE_URL !== process.env.DATABASE_URL ||
    process.env.AR00_BASELINE_HEAD !== '671fedf7f2b2f39ecaf4f63210f439861b6bf8ff') {
    throw new Error('Use run-owned.py on the frozen product subject');
}

type Trigger = { table_name: string; trigger_name: string; function_name: string; enabled: string };
type ForeignKey = { parent: string; child: string; delete_action: string; update_action: string };

describe('AR-00 migrated database effects for normal HTTP writers', () => {
    afterAll(() => db.$disconnect());

    it('installs exactly the package, batch audit and receiving history trigger guards', async () => {
        const rows = await db.$queryRaw<Trigger[]>`
            SELECT c.relname::text AS table_name, t.tgname::text AS trigger_name,
                   p.proname::text AS function_name, t.tgenabled::text AS enabled
            FROM pg_trigger t
            JOIN pg_class c ON c.oid = t.tgrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_proc p ON p.oid = t.tgfoid
            WHERE n.nspname = 'public' AND NOT t.tgisinternal
            ORDER BY c.relname, t.tgname
        `;
        expect(rows.every(row => row.enabled === 'O')).toBe(true);
        expect(rows.map(row => [row.table_name, row.trigger_name, row.function_name])).toEqual([
            ['product_batch_changes', 'product_batch_changes_no_truncate', 'reject_product_batch_change_mutation'],
            ['product_batch_changes', 'product_batch_changes_no_update_delete', 'reject_product_batch_change_mutation'],
            ['product_package_identifiers', 'package_identifier_set', 'guard_package_identifier_set'],
            ['product_package_identifiers', 'product_package_identifier_history', 'guard_package_identifier_history'],
            ['product_package_revisions', 'package_revision_identifier_set', 'guard_package_identifier_set'],
            ['product_package_revisions', 'product_package_revision_history', 'guard_package_revision_history'],
            ['product_packages', 'product_package_identity', 'guard_package_identity'],
            ['products', 'product_stock_unit', 'guard_product_stock_unit'],
            ['receiving_draft_revisions', 'receiving_draft_revisions_append_only', 'reject_receiving_draft_revision_change'],
        ]);
    });

    it('accounts for inbound foreign keys of every table physically deleted by a normal HTTP command', async () => {
        const rows = await db.$queryRaw<ForeignKey[]>`
            SELECT parent.relname::text AS parent, child.relname::text AS child,
                   c.confdeltype::text AS delete_action, c.confupdtype::text AS update_action
            FROM pg_constraint c
            JOIN pg_class parent ON parent.oid = c.confrelid
            JOIN pg_class child ON child.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = parent.relnamespace
            WHERE n.nspname = 'public' AND c.contype = 'f'
              AND parent.relname IN ('expenses', 'product_batches', 'role_permissions', 'shifts', 'user_roles')
            ORDER BY parent.relname, child.relname, c.conname
        `;
        // PostgreSQL codes: r = RESTRICT, n = SET NULL, c = CASCADE.
        expect(rows.map(row => [row.parent, row.child, row.delete_action, row.update_action])).toEqual([
            ['product_batches', 'inventory_transactions', 'r', 'c'],
            ['product_batches', 'product_batch_changes', 'r', 'r'],
            ['product_batches', 'sale_batch_allocations', 'r', 'c'],
            ['shifts', 'daily_settlements', 'r', 'c'],
            ['shifts', 'orders', 'n', 'c'],
        ]);
    });
});
