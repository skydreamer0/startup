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
