// Standalone check for this PR. Reuse the repository's native isolation, migration and grants.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isolated } from '../../scripts/recovery/owned-postgres-test.mjs';
const zones=['UTC','Asia/Taipei','America/Los_Angeles'];
await isolated(process.argv[2],async({cluster,backend})=>{
  assert(!existsSync(join(backend,'.env')), 'use a clean worktree with no .env');
  const pg=await cluster('tzmatrix'), template='rc2_stock_template';
  await pg.create(template);await pg.migrate(template);await pg.sql(template,'CREATE ROLE tz_runtime LOGIN');
  await pg.run('psql',[...pg.args,'-Xq','-d',template,'-v','runtime_role=tz_runtime','-f',join(backend,'prisma/roles/runtime-grants.sql')]);
  for(const [n,nodeZone] of zones.entries()) for(const [d,dbZone] of zones.entries()){
    const db='rc2_tz_'+n+d;
    await pg.run('createdb',[...pg.args,'-T',template,db]);
    await pg.sql('postgres',`ALTER DATABASE "${db}" SET TimeZone TO '${dbZone}'`);
    const url=role=>'postgresql://'+role+'@localhost/'+db+'?host='+encodeURIComponent(pg.s)+'&connection_limit=1';
    const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx','scripts/timezone-stock-cell.ts', '--owned-cell', dbZone],
      {cwd:backend,timeout:60000,env:{PATH:process.env.PATH,HOME:process.env.HOME,NODE_ENV:'production',TZ:nodeZone,
        DATABASE_URL:url('tz_runtime'),MATRIX_OWNER_URL:url('fixture_owner'),
        JWT_ACCESS_SECRET:'synthetic-private-socket-only-access-token', JWT_REFRESH_SECRET:'synthetic-private-socket-only-refresh-token'}});
    const records=stdout.split('\n').filter(x=>x.startsWith('STOCK_CELL '));assert.equal(records.length,1);
    console.log(records[0]);
  }
});
