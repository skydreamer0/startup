// Privately owned, disposable cluster only; never accepts a database URL or a production snapshot.
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isolated,testEnv} from './owned-postgres-test.mjs';
const scripts=fileURLToPath(new URL('./',import.meta.url));
const report=await isolated(process.argv[2],async({cluster,backend})=>{
 const built=resolve(process.env.PHARMACY_TEST_BUILT_BACKEND||backend),load=createRequire(join(built,'package.json'));
 const pg=await cluster('operator'),db='ph_operator';await pg.create(db);await pg.migrate(db);
 const url=u=>'postgresql://'+u+'@localhost/'+db+'?host='+encodeURIComponent(pg.s),runtime='pharmacy_runtime';
 await pg.run('psql',[...pg.args,'-Xq','-v','ON_ERROR_STOP=1','-d',db,'-f',join(backend,'prisma/roles/activate-inventory-ledger.sql')]);
 for(const f of ['local-compose-login.sql','runtime-grants.sql'])await pg.run('psql',[...pg.args,'-Xq','-d',db,'-v','runtime_role='+runtime,
  '-f',join(backend,'prisma/roles',f)],{PHARMACY_RUNTIME_PASSWORD:randomBytes(32).toString('hex')});
 const pwd=()=>randomBytes(33).toString('base64url'),t=randomUUID(),reader=randomUUID();
 const run=async(file,arg,input,role='fixture_owner')=>{
  const p=spawn(process.execPath,[join(scripts,file),...arg],{cwd:built,env:{...testEnv,DATABASE_URL:url(role)},stdio:['pipe','pipe','pipe']});
  const done=once(p,'close');let out='',err='';p.stdout.on('data',b=>out+=b);p.stderr.on('data',b=>err+=b);p.stdin.end(JSON.stringify(input));
  const [code]=await done;for(const s of [input.email,input.password,input.fullName,input.adminEmail,input.reason].filter(Boolean))assert.ok(!(out+err).includes(s),'Leaked sensitive input');
  return code===0?JSON.parse(out).status:'REFUSED';
 };
 const first={tenantId:t,adminId:reader,adminEmail:'readonly@example.test',adminName:'Synthetic reader',storeName:'Synthetic store',password:pwd()};
 assert.equal(await run('first-store-admin.cjs',[],first),'CREATED');
 const data=(profile,email)=>{const userId=randomUUID();return {tenantId:t,storeId:t,readerId:reader,userId,operationId:randomUUID(),profile,email,
  fullName:'Synthetic '+profile,password:pwd(),reason:'Synthetic onboarding',confirmation:'ENROLL:'+t+':'+userId+':'+profile};};
 const change=(i,k='ENROLL',role='fixture_owner')=>run('enroll-store-operator.cjs',[k],i,role);
 const c=data('CASHIER','cashier@example.test'),s=data('SUPERVISOR','supervisor@example.test');
 assert.equal(await change(c,'ENROLL',runtime),'REFUSED');
 for(const patch of [{storeId:randomUUID()},{readerId:randomUUID()},{userId:reader},{confirmation:'ENROLL'},{profile:'SUPER_ADMIN'},{password:'Admin@123!'}])
  assert.equal(await change({...c,...patch}),'REFUSED');
 assert.equal(await pg.sql(db,'SELECT count(*) FROM users'),'1');
 assert.deepEqual((await Promise.all([change(c),change(c)])).sort(),['ALREADY_APPLIED','ENROLLED']);
 assert.equal(await change(s),'ENROLLED');
 assert.equal(await change({...c,password:pwd()}),'REFUSED');assert.equal(await change({...c,operationId:randomUUID()}),'REFUSED');
 assert.equal(await pg.sql(db,"SELECT count(*) FROM audit_logs WHERE action='RC1_OPERATOR_ENROLLMENT'"),'2');
 Object.assign(process.env,{NODE_ENV:'production',DATABASE_URL:url(runtime),JWT_ACCESS_SECRET:pwd(),JWT_REFRESH_SECRET:pwd()});
 const {basePrisma}=load('./dist/lib/prisma.js');let server;
 try{
  await load('./dist/platform/access/runtime-role.js').assertRuntimeRole(basePrisma);
  server=load('./dist/app.js').createApp().listen(0,'127.0.0.1');await once(server,'listening');
  const api='http://127.0.0.1:'+server.address().port+'/api/v1/admin',req=(p,o={})=>fetch(api+p,{redirect:'error',signal:AbortSignal.timeout(5000),...o});
  const login=async(email,password)=>{const r=await req('/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,password})});
   assert.equal(r.status,200);return {authorization:'Bearer '+(await r.json()).data.accessToken};};
  const ch=await login(c.email,c.password),sh=await login(s.email,s.password),rh=await login(first.adminEmail,first.password);
  const me=async h=>{const r=await req('/auth/me',{headers:h});assert.equal(r.status,200);return (await r.json()).data.permissions.sort();};
  assert.deepEqual(await me(rh),['read:roles','read:users']);
  const cash=['manage:pos'];
  assert.deepEqual(await me(ch),cash);assert.deepEqual(await me(sh),[...cash,'manage:shifts','read:orders','read:products','read:shifts','create:orders','create:products','read:receipt_originals','register:refund','release:product_batches','update:products','upload:receipt_originals'].sort());
  for(const headers of [ch,sh])assert.equal((await req('/roles',{method:'POST',headers})).status,403);
  assert.equal((await req('/pos/products',{headers:ch})).status,200);assert.equal((await req('/pos/products',{headers:rh})).status,403);
  assert.equal((await req('/shifts/'+randomUUID(),{method:'DELETE',headers:ch})).status,403);
  const {email,fullName,password,...suspend}=c;suspend.operationId=randomUUID();suspend.confirmation='SUSPEND:'+t+':'+c.userId+':CASHIER';suspend.reason='Synthetic authorized offboarding';
  assert.equal(await change(suspend,'SUSPEND',runtime),'REFUSED');
  assert.equal(await change(suspend,'SUSPEND'),'SUSPENDED');assert.equal(await change(suspend,'SUSPEND'),'ALREADY_APPLIED');
  assert.equal((await req('/auth/me',{headers:ch})).status,401);assert.equal(await change(c),'REFUSED');assert.ok((await me(sh)).includes('manage:pos'));
  assert.equal(await pg.sql(db,"SELECT count(*) FROM audit_logs WHERE action='RC1_OPERATOR_SUSPENSION'"),'1');
  await pg.sql(db,"COMMENT ON DATABASE ph_operator IS 'pharmacy-recovery-hold:v1:"+'f'.repeat(64)+"'");
  assert.equal(await change(data('CASHIER','held@example.test')),'REFUSED');
 }finally{if(server){server.closeAllConnections();await new Promise(ok=>server.close(ok));}await basePrisma.$disconnect();}
 return {pg:await pg.sql(db,'SHOW server_version'),formalHttpPasswordLogin:true,readerUnchanged:true,profilesChecked:2,concurrentEnrollIdempotent:true,noPasswordReset:true,
   ownerAndHoldRequired:true,accountAdoptionRefused:true,suspendedToken:401,policyOfficeAssigned:false};
});
console.log(JSON.stringify({status:'PASS',...report,ownedClusterRemoved:true}));
