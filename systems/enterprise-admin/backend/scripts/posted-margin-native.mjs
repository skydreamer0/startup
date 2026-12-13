import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';

const [bin] = process.argv.slice(2);
await isolated(bin, async ({ cluster, backend }) => {
  assert(!existsSync(join(backend, '.env')), 'a clean synthetic worktree is required');
  const pg = await cluster('profit'), db = 'posted_margin_synthetic';
  await pg.create(db);
  await pg.migrate(db);
  // Before cutover, even an OUT tagged SALE has no v2 posting. This exercises
  // the same legacy lifecycle as the provenance diagnostic and admin trace.
  assert.equal(await pg.sql(db, `
    BEGIN;
    INSERT INTO tenants (id,name,slug) VALUES ('t','Synthetic ledger','legacy');
    INSERT INTO products (id,tenant_id,sku,name,stock_quantity,cost_price,retail_price,updated_at)
      VALUES ('p','t','SKU','Synthetic product',0,1,2,now());
    INSERT INTO product_batches (id,tenant_id,product_id,batch_number,quantity,status,expiry_date,cost_price)
      VALUES ('b','t','p','lot',0,'RELEASED','2099-01-01',1);
    INSERT INTO customers (id,tenant_id,updated_at) VALUES ('c','t',now());
    INSERT INTO orders (id,tenant_id,customer_id,total_amount,status,updated_at)
      VALUES ('o','t','c',2,'completed',now());
    INSERT INTO order_items (id,order_id,product_id,quantity,unit_price) VALUES ('i','o','p',1,2);
    INSERT INTO inventory_transactions (id,tenant_id,product_id,type,quantity,source_type,source_id,reference_id)
      VALUES ('m','t','p','OUT',1,'SALE','i','o');
    INSERT INTO sale_batch_allocations (id,tenant_id,product_id,batch_id,movement_id,order_id,order_item_id,
      quantity,expiry_date_at_sale,cost_evidence)
      VALUES ('a','t','p','b','m','o','i',1,'2099-01-01','{"version":1,"amount":"999"}');
    SELECT writer_generation FROM inventory_transactions WHERE id='m';
    DELETE FROM sale_batch_allocations WHERE id='a' RETURNING cost_evidence IS NULL;
    ROLLBACK;
  `), '1\nt');
  console.log('POSTED_LEGACY_PASS', 'v1 SALE ignores supplied cost and has no posted fact');
  await pg.sql(db, 'CREATE ROLE profit_runtime LOGIN');
  for (const script of ['runtime-grants', 'activate-inventory-ledger']) {
    await pg.run('psql', [...pg.args, '-Xq', '-d', db, '-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=profit_runtime',
      '-f', join(backend, 'prisma/roles', script + '.sql')]);
  }
  const socket = encodeURIComponent(pg.s);
  const url = role => `postgresql://${role}@localhost/${db}?host=${socket}&connection_limit=2`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/posted-margin-fixture.ts'], {
    cwd: backend, timeout: 120000, maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'America/Los_Angeles',
      NODE_ENV: 'test', PHARMACY_FINANCE_PROFILE: 'TEST_ONLY_V1',
      DATABASE_URL: url('profit_runtime'), POSTED_OWNER_URL: url('fixture_owner'),
      JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(),
      POSTED_BROWSER: process.env.POSTED_BROWSER ?? '', POSTED_EVIDENCE: process.env.POSTED_EVIDENCE ?? '' },
  });
  const lines = stdout.split('\n').filter(line => line.startsWith('POSTED_'));
  assert(lines.includes('POSTED_MARGIN_PASS'));
  console.log(lines.join('\n'));
});
