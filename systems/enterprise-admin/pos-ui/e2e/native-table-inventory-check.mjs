// Independent evidence for native POS read-only oracles; do not derive the
// expected set from their runtime snapshot or its rawTables manifest.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

export function assertNativeTableInventory(rawTables) {
  const prisma = new URL('../../backend/prisma/', import.meta.url);
  const migrations = new URL('migrations/', prisma);
  const schema = readFileSync(new URL('schema.prisma', prisma), 'utf8');
  const mapped = [...schema.matchAll(/@@map\("([a-z_]+)"\)/g)].map(m => m[1]);
  // These controls intentionally have no Prisma model or ordinary CRUD path.
  const sqlOnly = [
    'inventory_writer_cutover', 'receipt_device_intents', 'receipt_ocr_jobs', 'receipt_ocr_proposals',
    'store_policy_events', 'store_policy_officers',
  ];
  assert.deepEqual([...mapped, ...sqlOnly].sort(), rawTables);

  // Cross-check against independently declared tables in the migration chain.
  // The current schema uses ordinary CREATE TABLE declarations (no drops/renames).
  const created = readdirSync(migrations, { withFileTypes: true }).filter(e => e.isDirectory())
    .flatMap(e => [...readFileSync(new URL(e.name + '/migration.sql', migrations), 'utf8')
      .matchAll(/^CREATE TABLE\s+"?([a-z_]+)"?\s*\(/gmi)].map(m => m[1]));
  assert.deepEqual(created.sort(), rawTables);
}
