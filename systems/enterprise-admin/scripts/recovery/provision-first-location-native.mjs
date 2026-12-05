import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isolated } from './owned-postgres-test.mjs';
const script=fileURLToPath(new URL('./provision-first-location.sql',import.meta.url));
const report=await isolated(process.argv[2],async({cluster})=>{
  const pg=await cluster('src'),db='fixture',t=randomUUID(),i=randomUUID(),other=randomUUID();
  await pg.create(db); await pg.migrate(db);
  await pg.sql(db,`INSERT INTO tenants(id,name,slug) VALUES('${t}','Synthetic','fixture-first-location')`);
  const args={tenant_id:t,store_id:t,location_id:i,location_code:'B01',location_name:'首庫位'};
  const setup=(vars={},role='fixture_owner',env={})=>pg.run('psql',['-h',pg.s,'-p','5432','-U',role,'-Xq','-d',db,...Object.entries({...args,...vars}).flatMap(([k,v])=>['-v',k+'='+v]),'-f',script],env);
  const expect=(p,code)=>assert.rejects(p,e=>e.stderr.includes(code));
  assert.equal(await pg.sql(db,'SELECT count(*) FROM stock_locations'),'0');
  await expect(setup({location_id:'not-a-uuid'}),'EXPLICIT_PRIMARY_STORE_AND_LOCATION_REQUIRED');
  await expect(setup({store_id:other}),'EXPLICIT_PRIMARY_STORE_AND_LOCATION_REQUIRED');
  await expect(setup({tenant_id:other,store_id:other}),'ACTIVE_SINGLE_PRIMARY_STORE_REQUIRED');
  await pg.sql(db,'CREATE ROLE fixture_operator LOGIN');
  await expect(setup({},'fixture_operator'),'OWNER_SETUP_BLOCKED');
  await expect(setup({},'fixture_owner',{PHARMACY_RECOVERY_GENERATION:'held'}),'OWNER_SETUP_BLOCKED');
  const existingGuest=randomUUID();
  await pg.sql(db,`INSERT INTO customers(id,name,phone,tenant_id,updated_at) VALUES('${existingGuest}','Synthetic conflicting identity','WALK_IN','${t}',now())`);
  await expect(setup(),'WALK_IN_IDENTITY_CONFLICT');
  assert.equal(await pg.sql(db,'SELECT count(*) FROM stock_locations'),'0'); // Atomic rollback, never co-opt another identity.
  await pg.sql(db,`DELETE FROM customers WHERE id='${existingGuest}'`); // Only this runner's owned synthetic record.
  await Promise.all([setup(),setup()]);
  const guest=await pg.sql(db,`SELECT id FROM customers WHERE tenant_id='${t}' AND phone='WALK_IN' AND name='散客'`);
  assert.match(guest,/^[0-9a-f-]{36}$/); await setup();
  assert.equal(await pg.sql(db,"SELECT count(*)||':'||min(id) FROM customers"),'1:'+guest);
  assert.equal(await pg.sql(db,"SELECT count(*)||':'||min(id)||':'||min(code) FROM stock_locations"),'1:'+i+':B01');
  await expect(setup({location_name:'Changed'}),'FIRST_LOCATION_ALREADY_CONFIGURED_DIFFERENTLY');
  await expect(setup({location_id:other}),'FIRST_LOCATION_ALREADY_CONFIGURED_DIFFERENTLY');
  await pg.sql(db,`INSERT INTO stock_locations(id,tenant_id,store_id,code,name) VALUES('${other}','${t}','${t}','B02','Other')`);
  await expect(setup(),'FIRST_LOCATION_ALREADY_CONFIGURED_DIFFERENTLY');
  await pg.sql(db,`COMMENT ON DATABASE fixture IS 'pharmacy-recovery-hold:v1:${'a'.repeat(64)}'`);
  await expect(setup(),'OWNER_SETUP_BLOCKED');
  assert.equal(await pg.sql(db,'SELECT count(*) FROM stock_locations'),'2');
  return {status:'PASS',postgres:await pg.sql(db,'SHOW server_version'),migrations:+await pg.sql(db,'SELECT count(*) FROM _prisma_migrations'),
    emptyStoreInitialized:true,scopedWalkInProvisioned:true,guestIdentityConflictRolledBack:true,parallelIdempotency:true,wrongScopeDenied:true,nonOwnerDenied:true,holdDenied:true,conflictingInputsDenied:true,multipleLocationsDenied:true};
});
console.log(JSON.stringify({...report,fixtureRemoved:true}));
