import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';

const [bin] = process.argv.slice(2);
await isolated(bin, async ({ cluster, backend }) => {
  assert(!existsSync(join(backend, '.env')), 'clean synthetic checkout required');
  const pg = await cluster('reserve');
  const db = 'ar11_reservation';
  await pg.create(db);
  await pg.migrate(db);
  await pg.sql(db, 'CREATE ROLE reservation_runtime LOGIN');
  async function setup(name) {
    await pg.run('psql', [...pg.args, '-Xq', '-d', db, '-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=reservation_runtime',
      '-f', join(backend, 'prisma/roles/' + name + '.sql')]);
  }
  await setup('runtime-grants');
  await pg.sql('postgres', "ALTER DATABASE ar11_reservation SET timezone TO 'Asia/Taipei'");
  const url = role => 'postgresql://' + role + '@localhost/' + db + '?host=' + encodeURIComponent(pg.s);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'America/Los_Angeles',
    NODE_ENV: 'test', DATABASE_URL: url('reservation_runtime'),
    MATRIX_OWNER_URL: url('fixture_owner'), JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID() };
  for (const phase of ['preflight', 'exercise', 'restart']) {
    if (phase === 'exercise') await setup('activate-inventory-ledger');
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', 'scripts/reservation-cell.ts', phase], { cwd: backend, timeout: 90_000, env });
    const lines = stdout.split('\n').filter(line => line.startsWith('RESERVATION_'));
    assert(lines.includes('RESERVATION_PASS ' + phase), lines.join('\n'));
    console.log(lines.join('\n'));
  }
});
console.log('RESERVATION_CLEANUP stopped and removed private cluster');
