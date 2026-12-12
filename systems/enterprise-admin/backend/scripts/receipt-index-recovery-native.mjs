// No external DB, URLs or original store. The launcher owns the entire PG fixture.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import console from 'node:console';
import process from 'node:process';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';

assert(!process.env.DATABASE_URL && !process.env.PHARMACY_TEST_PRISMA_CLI);
assert(process.env.PG_BINDIR);
await isolated(process.env.PG_BINDIR, async ({ cluster, backend }) => {
  assert(!existsSync(join(backend, '.env')));
  const pg = await cluster('reports');
  const name = 'index_recovery_fixture';
  await pg.create(name);
  await pg.migrate(name);
  await pg.sql(name, 'CREATE ROLE index_runtime LOGIN');
  for (const script of ['runtime-grants', 'activate-inventory-ledger']) {
    await pg.run('psql', [...pg.args, '-Xq', '-d', name, '-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=index_runtime',
      '-f', join(backend, 'prisma/roles/' + script + '.sql')]);
  }
  mkdirSync(join(pg.s, 'originals'), { mode: 0o700 });
  const url = role => 'postgresql://' + role + '@localhost/' + name + '?host=' + encodeURIComponent(pg.s);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: pg.s, GOMAXPROCS: '1',
    NODE_ENV: 'test', DATABASE_URL: url('index_runtime'), INDEX_TEST_OWNER: url('fixture_owner'),
    JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(),
    PHARMACY_RECEIPT_ORIGINAL_ROOT: join(pg.s, 'originals'),
  };
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'scripts/receipt-index-recovery-fixture.ts'], { cwd: backend, env, timeout: 60_000 });
  const lines = stdout.split('\n').filter(line => line.startsWith('PASS '));
  assert(lines.includes('PASS index recovery complete'));
  console.log(lines.join('\n'));
});
console.log('PASS private PG and synthetic original removed');
