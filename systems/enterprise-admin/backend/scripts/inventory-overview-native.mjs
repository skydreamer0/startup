import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
import {isolated} from '../../scripts/recovery/owned-postgres-test.mjs';
const [bin,chrome]=process.argv.slice(2);
await isolated(bin,async({cluster,backend})=>{
  const pg=await cluster('overview'),db='rc2_inventory_overview';
  assert(!existsSync(join(backend,'.env')),'use a clean synthetic worktree');
  await pg.create(db);await pg.migrate(db);await pg.sql(db,'CREATE ROLE overview_runtime LOGIN');
  await pg.run('psql',[...pg.args,'-Xq','-d',db,'-v','runtime_role=overview_runtime','-f',join(backend,'prisma/roles/runtime-grants.sql')]);
  const legacy='rc2_inventory_legacy';
  await pg.run('createdb',[...pg.args,'-T',db,legacy]);
  // Verify and activate the production ledger writer gate only on the brand-new synthetic cluster.
  await pg.run('psql',[...pg.args,'-Xq','-d',db,'-v','ON_ERROR_STOP=1','-f',join(backend,'prisma/roles/activate-inventory-ledger.sql')]);
  for(const name of [legacy,db]){
  await pg.sql('postgres',`ALTER DATABASE "${name}" SET timezone TO 'Asia/Taipei'`);
  const url=role=>'postgresql://'+role+'@localhost/'+name+'?host='+encodeURIComponent(pg.s);
  const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx','scripts/inventory-overview-cell.ts'],{
    cwd:backend,timeout:240000,maxBuffer:8*1024*1024,env:{PATH:process.env.PATH,HOME:process.env.HOME,TZ:'America/Los_Angeles',
    NODE_ENV:'production',DATABASE_URL:url('overview_runtime'),MATRIX_OWNER_URL:url('fixture_owner'),WORKBENCH_CHROME:chrome??process.env.PHARMACY_WORKBENCH_BROWSER??'',
    PHARMACY_WORKBENCH_EVIDENCE:process.env.PHARMACY_WORKBENCH_EVIDENCE??'',
    JWT_ACCESS_SECRET:'synthetic-stock-only-test-access-secret',JWT_REFRESH_SECRET:'synthetic-stock-only-test-refresh-secret'}});
  const lines=stdout.trim().split('\n').filter(l=>l.startsWith('WORKBENCH_'));assert(lines.some(l=>l.startsWith(name===legacy?'WORKBENCH_LEGACY_PASS ':'WORKBENCH_API_PASS ')),lines.join('\n'));console.log(lines.join('\n'));
  }
});
