import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { isolated,testEnv } from '../../scripts/recovery/owned-postgres-test.mjs';
const bin=process.argv[2], st='10000000-0000-4000-8000-000000000001', ids=[1,2,3].map(i=>'20000000-0000-4000-8000-00000000000'+i);
const matrix=process.argv[3]==='--timezone-matrix';
assert(process.argv.length===3 || (process.argv.length===4 && matrix));
const zones=['UTC','Asia/Taipei','America/Los_Angeles'];
// Each pair gets the same pre-existing formal journey in its own fresh database/cluster.
for(const nodeZone of matrix?zones:[null]) for(const dbZone of matrix?zones:[null]) await isolated(bin,async({cluster,backend})=>{
 const pg=await cluster('policy'),db='rc1_synthetic_policy';
 await pg.create(db);
 if(dbZone)await pg.sql('postgres',`ALTER DATABASE "${db}" SET TimeZone TO '${dbZone}'`);
 await pg.migrate(db);
 await pg.sql(db,`INSERT INTO tenants(id,name,slug) VALUES ('${st}','fixture','synthetic-policy');
 INSERT INTO users(id,tenant_id,email,full_name,password_hash,updated_at) VALUES
 ${ids.map((id,i)=>"('"+id+"','"+st+"','p"+i+"@fixture.invalid','fixture','not-a-hash',now())").join(',')};
 CREATE ROLE policy_runtime LOGIN;`);
 await pg.run('psql',[...pg.args,'-Xq','-v','ON_ERROR_STOP=1','-v','runtime_role=policy_runtime','-d',db,'-f',join(backend,'prisma/roles/runtime-grants.sql')]);
 const script=join(backend,'../scripts/recovery/appoint-store-policy-officer.sql');
 const appoint=(role,actor,op,before,after,extra={})=>pg.run('psql',[...pg.args,'-U',role,'-Xq',
 '-v','tenant_id='+st,'-v','store_id='+st,'-v','actor_id='+actor,'-v','operation_id='+op,
 '-v','expected_office='+before,'-v','new_office='+after,'-v','reason=synthetic appointment','-d',db,'-f',script],extra);
 const ownerOp=randomUUID(), idem=()=>appoint('fixture_owner',ids[0],ownerOp,'NONE','OWNER');
 await assert.rejects(appoint('policy_runtime',ids[0],ownerOp,'NONE','OWNER'),/OWNER_SETUP_BLOCKED/);
 await assert.rejects(appoint('fixture_owner',ids[0],ownerOp,'NONE','OWNER',{PHARMACY_RECOVERY_GENERATION:'synthetic'}),/OWNER_SETUP_BLOCKED/);
 await assert.rejects(appoint('fixture_owner',randomUUID(),ownerOp,'NONE','OWNER'),/ACTIVE_STORE_MEMBER_REQUIRED/);
 await idem();await idem();await appoint('fixture_owner',ids[1],randomUUID(),'NONE','SUPERVISOR');
 await assert.rejects(appoint('fixture_owner',ids[0],randomUUID(),'NONE','SUPERVISOR'),/APPOINTMENT_STALE/);
 assert.equal(await pg.sql(db,"SELECT count(*) FROM audit_logs WHERE action='STORE_POLICY_OFFICE_CHANGE'"),'2');
 const second=randomUUID(); await appoint('fixture_owner',ids[2],second,'NONE','SUPERVISOR');
 await appoint('fixture_owner',ids[2],randomUUID(),'SUPERVISOR','NONE');
 assert.equal(await pg.sql(db,'SELECT count(*) FROM store_policy_events'),'0');
 console.log('OFFICE_BOOTSTRAP_PASS: owner-only exact appointment, idempotent replay, revoked appointment, held DB/stale/member/role denials; zero policy activations');
 const env={...testEnv,...(matrix?{TZ:nodeZone,RC2_FORMAL_DB_ZONE:dbZone}:{}),NODE_ENV:'production',DATABASE_URL:'postgresql://policy_runtime@localhost/'+db+'?host='+encodeURIComponent(pg.s)};
 const out=await promisify(execFile)(process.execPath,['--import','tsx',join(backend,'scripts/store-trial-policy-fixture.ts'),st,...ids],{cwd:backend,env,timeout:30000});
 assert.match(out.stdout,/POLICY_RUNTIME_PASS/);console.log(out.stdout.trim());
 const end=await promisify(execFile)(process.execPath,['--import','tsx',join(backend,'scripts/store-trial-journey-fixture.ts')],{cwd:backend,
 env:{...env,JWT_ACCESS_SECRET:'fixture-access-key-for-synthetic-rc1-only',JWT_REFRESH_SECRET:'fixture-refresh-key-for-synthetic-rc1-only',
 RC1_FIXTURE_OWNER_URL:'postgresql://fixture_owner@localhost/'+db+'?host='+encodeURIComponent(pg.s)},timeout:60000});
 assert.match(end.stdout,/FORMAL_HTTP_PASS/);console.log(end.stdout.trim());
});
