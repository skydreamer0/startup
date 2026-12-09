// Run only against a newly created Unix-socket-only cluster. Reject ambient URLs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isolated, testEnv } from '../../scripts/recovery/owned-postgres-test.mjs';

const zones = ['UTC', 'Asia/Taipei', 'America/Los_Angeles'];
const failures = [];
const args=process.argv.slice(2);
const withStock=args.includes('--with-stock'), [bin,browser]=args.filter(arg=>arg!=='--with-stock');
await isolated(bin, async ({ cluster, backend }) => {
  const pg = await cluster('tzmatrix'), template = 'rc2_synthetic_template';
  await pg.create(template);
  await pg.migrate(template);
  await pg.sql(template, 'CREATE ROLE tz_runtime LOGIN');
  await pg.run('psql', [...pg.args, '-Xq', '-v', 'ON_ERROR_STOP=1', '-v', 'runtime_role=tz_runtime',
    '-d', template, '-f', join(backend, 'prisma/roles/runtime-grants.sql')]);
  for (const [n, nodeZone] of zones.entries()) for (const [d, dbZone] of zones.entries()) {
    const db = 'rc2_tz_' + n + d;
    await pg.run('createdb', [...pg.args, '-T', template, db]);
    // All names/zone values are generated from the closed lists above.
    await pg.sql(template,`ALTER DATABASE "${db}" SET TimeZone TO '${dbZone}'`);
    const url = role => 'postgresql://' + role + '@localhost/' + db + '?host=' + encodeURIComponent(pg.s) + '&connection_limit=1';
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx',
        join(backend, 'scripts/timezone-report-cell.ts'), nodeZone, dbZone], {cwd: backend, timeout: 90000, env: {
        ...testEnv, MATRIX_STOCK: withStock ? 'yes' : 'no', MATRIX_BROWSER: n===2 && d===1 && browser ? browser : '', NODE_ENV: 'production', TZ:nodeZone, DATABASE_URL:url('tz_runtime'), MATRIX_OWNER_URL:url('fixture_owner'),
        JWT_ACCESS_SECRET:'synthetic-rc2-report-read-access-only', JWT_REFRESH_SECRET:'synthetic-rc2-report-read-refresh-only',
      }});
      const rows=stdout.split('\n').filter(line=>line.startsWith('TZ_CELL '));
      assert.equal(rows.length,1);
      console.log(rows[0]); if(!JSON.parse(rows[0].slice(8)).passed) failures.push([nodeZone,dbZone]);
    } catch (e) {
      console.error('CELL_ERROR', nodeZone, dbZone, (e.stderr || e.message).replace(/postgresql:\/\/\S+/g,'<redacted>'));
      failures.push([nodeZone,dbZone]);
    }
  }
});
if(failures.length) { console.error('FAILED_CELLS '+JSON.stringify(failures)); process.exitCode=1; }
