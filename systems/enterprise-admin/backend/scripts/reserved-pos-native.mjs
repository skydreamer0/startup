import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { promisify } from 'node:util';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';

const [bin, screenshotPath] = process.argv.slice(2);
const evidence = resolve(screenshotPath);
assert(!existsSync(evidence), 'use a fresh screenshot directory');
assert(!process.env.DATABASE_URL, 'no caller database');
assert.equal(process.platform, 'darwin');
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
assert(existsSync(chrome));
mkdirSync(evidence, { mode: 0o700 });

await isolated(bin, async ({ cluster, backend }) => {
  assert(!existsSync(join(backend, '.env')), 'clean synthetic checkout required');
  const pg = await cluster('till');
  const db = 'reserved_pos_synthetic';
  await pg.create(db);
  await pg.migrate(db);
  await pg.sql(db, 'CREATE ROLE till_runtime LOGIN');
  for (const script of ['runtime-grants', 'activate-inventory-ledger']) {
    await pg.run('psql', [...pg.args, '-Xq', '-d', db, '-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=till_runtime',
      '-f', join(backend, 'prisma/roles/' + script + '.sql')]);
  }
  await pg.sql('postgres', "ALTER DATABASE reserved_pos_synthetic SET timezone TO 'Asia/Taipei'");
  const url = role => 'postgresql://' + role + '@localhost/' + db + '?host=' + encodeURIComponent(pg.s);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: pg.s, TZ: 'America/Los_Angeles', GOMAXPROCS: '1',
    NODE_ENV: 'test', DATABASE_URL: url('till_runtime'), MATRIX_OWNER_URL: url('fixture_owner'),
    JWT_ACCESS_SECRET: randomUUID(), JWT_REFRESH_SECRET: randomUUID(),
    TILL_CHROME: chrome, TILL_EVIDENCE: evidence,
  };
  try {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', 'scripts/reserved-pos-browser.ts'], { cwd: backend, timeout: 100_000, env });
    const lines = stdout.split('\n').filter(line => line.startsWith('TILL_'));
    assert(lines.includes('TILL_COMPLETED'), 'the browser must finish all checks');
    console.log(lines.join('\n'));
  } catch (error) {
    const output = (error.stdout ?? '').split('\n').filter(line => line.startsWith('TILL_'));
    console.error(output.join('\n'), error.stderr?.slice(-1800));
    throw Error('Reserved POS synthetic checks failed');
  }
});
console.log('TILL_CLEANUP private PostgreSQL cluster stopped and removed');
