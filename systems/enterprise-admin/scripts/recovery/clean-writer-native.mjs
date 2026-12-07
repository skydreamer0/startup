import assert from 'node:assert/strict';
import {copyFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isolated} from './owned-postgres-test.mjs';

const report=await isolated(process.argv[2],async({base,backend,cluster})=>{
  const pg=await cluster('local'), mount=join(base,'setup');
  await mkdir(mount,{mode:0o700});
  const script=join(mount,'rc1-clean-writer.sql');
  await copyFile(fileURLToPath(new URL('./rc1-clean-writer.sql',import.meta.url)),script);
  await copyFile(join(backend,'prisma/roles/activate-inventory-ledger.sql'),join(mount,'activate-inventory-ledger.sql'));
  await pg.create('clean');await pg.migrate('clean');
  // Clone only the synthetic freshly migrated template before either path begins.
  await pg.run('createdb',[...pg.args,'-T','clean','occupied']);
  const setup=(db,env={})=>pg.run('psql',[...pg.args,'-Xq','-d',db,'-f',script],env);
  const count=db=>pg.sql(db,'SELECT count(*) FROM inventory_writer_cutover WHERE generation=2');
  assert.equal(await count('clean'),'0');
  await assert.rejects(setup('clean',{PHARMACY_RECOVERY_GENERATION:'synthetic'}),e=>e.stderr.includes('NORMAL_DATABASE_BOOTSTRAP_BLOCKED'));
  await setup('clean');await setup('clean');assert.equal(await count('clean'),'1');
  await pg.sql('occupied',"INSERT INTO tenants(id,name,slug) VALUES('synth','Synthetic','synthetic')");
  await assert.rejects(setup('occupied'),e=>e.stderr.includes('PREEXISTING_SITE_NEEDS_RECONCILED_WRITER_CUTOVER'));
  assert.equal(await count('occupied'),'0');
  await pg.sql('clean',"COMMENT ON DATABASE clean IS 'pharmacy-recovery-hold:v1:"+'a'.repeat(64)+"'");
  await assert.rejects(setup('clean'),e=>e.stderr.includes('NORMAL_DATABASE_BOOTSTRAP_BLOCKED'));
  return {postgres:await pg.sql('postgres','SHOW server_version'),cleanInstallWriter:2,retry:'same',legacySite:'refused',restoreHeld:'refused'};
});
console.log(JSON.stringify({status:'PASS',...report,ownedClusterRemoved:true}));
