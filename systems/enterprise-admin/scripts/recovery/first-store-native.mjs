import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isolated,testEnv} from './owned-postgres-test.mjs';

const script=fileURLToPath(new URL('first-store-admin.cjs',import.meta.url));
const report=await isolated(process.argv[2],async({cluster,backend})=>{
  const built=resolve(process.env.PHARMACY_TEST_BUILT_BACKEND||backend),load=createRequire(join(built,'package.json'));
  const pg=await cluster('store'),db='ph_first';await pg.create(db);await pg.migrate(db);
  const url=user=>'postgresql://'+user+'@localhost/'+db+'?host='+encodeURIComponent(pg.s);
  const indata={adminId:randomUUID(),tenantId:randomUUID(),storeName:'Synthetic single store',adminName:'Synthetic operator',
    adminEmail:'setup@example.test',password:randomBytes(33).toString('base64url')};
  const run=async(a,role='fixture_owner',extra={})=>{
    const p=spawn(process.execPath,[script],{cwd:built,env:{...testEnv,DATABASE_URL:url(role),...extra},stdio:['pipe','pipe','pipe']});
    let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.stdin.end(JSON.stringify(a));
    const [code]=await once(p,'close');for(const str of [a.password,a.adminEmail,a.adminName])assert.ok(!(out+err).includes(str),'Input identity/secret leaked');
    return {code,status:code===0?JSON.parse(out).status:'REFUSED'};
  };
  assert.equal((await run({...indata,password:'Admin@123!'})).status,'REFUSED');
  assert.equal((await run(indata,'fixture_owner',{PHARMACY_RECOVERY_READ_GRANTS:'held'})).status,'REFUSED');
  assert.equal((await run(indata)).status,'REFUSED'); // V2 ledger not yet installed
  await pg.run('psql',[...pg.args,'-Xq','-v','ON_ERROR_STOP=1','-d',db,'-f',join(backend,'prisma/roles/activate-inventory-ledger.sql')]);
  await pg.sql(db,'CREATE ROLE fixture_reader LOGIN');
  assert.equal((await run(indata,'fixture_reader')).status,'REFUSED');
  assert.equal(await pg.sql(db,'SELECT count(*) FROM tenants'),'0');
  assert.deepEqual((await Promise.all([run(indata),run(indata)])).map(x=>x.status).sort(),['ALREADY_PROVISIONED','CREATED']);
  const initialHash=await pg.sql(db,`SELECT password_hash FROM users WHERE id='${indata.adminId}'`);
  assert.match(initialHash,/^\$argon2id\$/);
  for(const patch of [{password:randomBytes(32).toString('hex')},{tenantId:randomUUID()},{storeName:'different'},{adminEmail:'other@example.test'}])
    assert.equal((await run({...indata,...patch})).status,'REFUSED');
  assert.equal(await pg.sql(db,`SELECT password_hash FROM users WHERE id='${indata.adminId}'`),initialHash);
  assert.equal(await pg.sql(db,'SELECT count(*) FROM users'),'1');
  const runtime='pharmacy_runtime';
  for(const filename of ['local-compose-login.sql','runtime-grants.sql'])await pg.run('psql',[...pg.args,'-Xq','-d',db,'-v','runtime_role='+runtime,
    '-f',join(backend,'prisma/roles',filename)],{PHARMACY_RUNTIME_PASSWORD:randomBytes(32).toString('hex')});
  Object.assign(process.env,{NODE_ENV:'production',DATABASE_URL:url(runtime),JWT_ACCESS_SECRET:randomBytes(32).toString('hex'),JWT_REFRESH_SECRET:randomBytes(32).toString('hex')});
  const {basePrisma}=load('./dist/lib/prisma.js');let server;
  try{
    await load('./dist/platform/access/runtime-role.js').assertRuntimeRole(basePrisma);
    server=load('./dist/app.js').createApp().listen(0,'127.0.0.1');await once(server,'listening');
    const api='http://127.0.0.1:'+server.address().port+'/api/v1/admin';
    const req=(path,options={})=>fetch(api+path,{...options,redirect:'error',signal:AbortSignal.timeout(5000)});
    const login=await req('/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:indata.adminEmail,password:indata.password})});
    assert.equal(login.status,200);
    const auth={authorization:'Bearer '+(await login.json()).data.accessToken};
    const me=await req('/auth/me',{headers:auth});assert.equal(me.status,200);
    const profile=(await me.json()).data;
    assert.equal(profile.id,indata.adminId);assert.deepEqual(profile.permissions.sort(),['read:roles','read:users']);
    assert.equal((await req('/users',{headers:auth})).status,200);
    assert.equal((await req('/roles',{headers:auth})).status,200);
    for(const path of ['/users','/roles','/pos/checkout','/pos/refund-commands'])assert.equal((await req(path,{method:'POST',headers:auth})).status,403,path);
  }finally{if(server){server.closeAllConnections();await new Promise(ok=>server.close(ok));}await basePrisma.$disconnect();}
  await pg.sql(db,"COMMENT ON DATABASE ph_first IS 'pharmacy-recovery-hold:v1:"+'f'.repeat(64)+"'");
  assert.equal((await run(indata)).status,'REFUSED');
  return {pg:await pg.sql(db,'SHOW server_version'),users:1,adminHttpLogin:200,readUsers:200,readRoles:200,createUserOrRole:403,
    checkoutOrRefund:403,concurrentIdempotency:true,noAutomaticPasswordReset:true,holdRefused:true};
});
console.log(JSON.stringify({status:'PASS',...report,ownedClusterRemoved:true}));
