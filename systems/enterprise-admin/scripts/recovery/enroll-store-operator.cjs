'use strict';
// Offline DB owner confirmation, never a web API or an expansion of the setup reader.
const {createRequire}=require('node:module');
const {join}=require('node:path');
const {randomUUID}=require('node:crypto');
const {cleanInput}=require('./first-store-admin.cjs');
const need=x=>{if(!x)throw Error('Operator change refused');};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// /shifts also permits tenant-wide deletion; only a supervisor schedules/open-closes shifts.
const cashier=['manage:pos'];
const grants={CASHIER:cashier,SUPERVISOR:[...cashier,'manage:shifts','read:orders','read:products','read:shifts','create:orders','create:products','read:receipt_originals',
  'register:refund','release:product_batches','update:products','upload:receipt_originals'].sort()};
const fields=['tenantId','storeId','readerId','userId','operationId','profile','reason','confirmation'];
function validate(i,kind){
  const enrolling=kind==='ENROLL';
  need((enrolling||kind==='SUSPEND')&&i&&Object.keys(i).sort().join()===
    [...fields,...(enrolling?['email','fullName','password']:[])].sort().join());
  for(const id of [i.tenantId,i.storeId,i.readerId,i.userId,i.operationId])need(typeof id==='string'&&uuid.test(id));
  need(i.tenantId===i.storeId&&new Set([i.tenantId,i.readerId,i.userId,i.operationId]).size===4&&typeof i.profile==='string'&&Object.hasOwn(grants,i.profile));
  need(i.confirmation===kind+':'+i.storeId+':'+i.userId+':'+i.profile&&typeof i.reason==='string'&&
    i.reason===i.reason.trim()&&i.reason.length>0&&i.reason.length<=240&&!/[\x00-\x1f\x7f]/.test(i.reason));
  if(enrolling)cleanInput({tenantId:i.tenantId,adminId:i.userId,adminEmail:i.email,adminName:i.fullName,password:i.password,storeName:'Single store operator'});
}
const userInclude={userRoles:{include:{role:{include:{rolePermissions:{include:{permission:true}}}}}}};
const equal=(role,rights)=>role.rolePermissions.map(r=>r.permission.action+':'+r.permission.resource).sort().join()===rights.join();
async function provisionOperator(db,crypto,i,kind='ENROLL'){
  validate(i,kind);
  need(process.env.PHARMACY_RECOVERY_GENERATION===undefined&&process.env.PHARMACY_RECOVERY_READ_GRANTS===undefined);
  const enrolling=kind==='ENROLL',action=enrolling?'RC1_OPERATOR_ENROLLMENT':'RC1_OPERATOR_SUSPENSION';
  const authority=async tx=>{
    const [r]=await tx.$queryRaw`SELECT d.datdba=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)
      AND session_user=current_user AND NOT coalesce(starts_with(pg_catalog.shobj_description(d.oid,'pg_database'),'pharmacy-recovery-hold'),false) AS allowed,
      session_user::text AS actor FROM pg_catalog.pg_database d WHERE d.datname=current_database()`;
    need(r?.allowed);return r.actor;
  };
  await authority(db); // no password work on a refused connection
  const hash=enrolling?await crypto.hashPassword(i.password):null;
  return db.$transaction(async tx=>{
    await tx.$executeRaw`SET LOCAL lock_timeout='5s'`;await tx.$executeRaw`SET LOCAL row_security=off`;
    await tx.$executeRaw`LOCK TABLE public.tenants,public.stores,public.users,public.roles,public.permissions,
      public.store_memberships,public.user_roles,public.role_permissions IN SHARE ROW EXCLUSIVE MODE`;
    const actor=await authority(tx);
    const [ready]=await tx.$queryRaw`SELECT EXISTS(SELECT FROM public.inventory_writer_cutover WHERE generation=2)
      AND EXISTS(SELECT FROM public.tenants t JOIN public.stores s ON s.tenant_id=t.id AND s.id=t.id
        WHERE t.id=${i.tenantId} AND NOT t.has_secondary_stock_scope AND s.archived_at IS NULL) AS ok`;need(ready.ok);
    need(await tx.tenant.count()===1&&await tx.store.count()===1);
    const member=(userId,active)=>tx.storeMembership.count({where:{userId,tenantId:i.tenantId,storeId:i.storeId,revokedAt:active?null:{not:null}}});
    const reader=await tx.user.findUnique({where:{id:i.readerId},include:userInclude}),rr=reader?.userRoles[0]?.role;
    need(reader?.tenantId===i.tenantId&&reader.status==='active'&&!reader.deletedAt&&!reader.employeeCode&&
      reader.userRoles.length===1&&rr.name==='LOCAL_SETUP_READER'&&rr.tenantId===i.tenantId&&rr.isSystem&&!rr.deletedAt&&
      equal(rr,['read:roles','read:users'])&&await member(reader.id,true)===1);
    const profileName='RC1_OPERATOR_'+i.profile,rights=grants[i.profile],memo=JSON.stringify({readerId:i.readerId,profile:i.profile,rights});
    const prior=await tx.auditLog.findUnique({where:{id:i.operationId}});
    if(prior)need(prior.tenantId===i.tenantId&&prior.storeId===i.storeId&&prior.commandId===i.operationId&&prior.action===action&&
      prior.resourceType==='StoreOperator'&&prior.resourceId===i.userId&&prior.newValue===memo&&prior.reason===i.reason);
    const lookup=()=>tx.user.findUnique({where:{id:i.userId},include:userInclude});
    let user=await lookup();
    if(enrolling&&!prior){
      need(!user&&!await tx.user.findUnique({where:{email:i.email}})); // no account adoption, reset or reopening
      let role=await tx.role.findUnique({where:{name_tenantId:{name:profileName,tenantId:i.tenantId}},include:userInclude.userRoles.include.role.include});
      if(!role){
        role=await tx.role.create({data:{id:randomUUID(),name:profileName,tenantId:i.tenantId,isSystem:true}});
        for(const key of rights){
          const [action,resource]=key.split(':');
          const p=await tx.permission.upsert({where:{action_resource:{action,resource}},update:{},create:{action,resource}});
          await tx.rolePermission.create({data:{roleId:role.id,permissionId:p.id}});
        }
      }else need(role.isSystem&&!role.deletedAt&&equal(role,rights));
      await tx.user.create({data:{id:i.userId,email:i.email,fullName:i.fullName,passwordHash:hash,tenantId:i.tenantId}});
      await tx.userRole.create({data:{userId:i.userId,roleId:role.id,tenantId:i.tenantId}});
      user=await lookup();
    }
    const role=user?.userRoles[0]?.role;
    need(user?.tenantId===i.tenantId&&!user.deletedAt&&!user.employeeCode&&user.userRoles.length===1&&role.tenantId===i.tenantId&&
      role.isSystem&&!role.deletedAt&&role.name===profileName&&equal(role,rights));
    if(enrolling)need(user.status==='active'&&await member(user.id,true)===1&&user.email===i.email&&user.fullName===i.fullName&&await crypto.verifyPassword(user.passwordHash,i.password));
    else if(!prior){
      need(user.status==='active'&&await member(user.id,true)===1);
      need(await tx.auditLog.count({where:{tenantId:i.tenantId,storeId:i.storeId,resourceId:i.userId,action:'RC1_OPERATOR_ENROLLMENT',newValue:memo}})===1);
      await tx.user.update({where:{id:user.id},data:{status:'suspended'}});
      const m=await tx.storeMembership.updateMany({where:{tenantId:i.tenantId,storeId:i.storeId,userId:user.id,revokedAt:null},data:{revokedAt:new Date()}});need(m.count===1);
    }else need(user.status==='suspended'&&await member(user.id,false)===1);
    if(!prior)await tx.auditLog.create({data:{id:i.operationId,commandId:i.operationId,action,tenantId:i.tenantId,storeId:i.storeId,
      resourceType:'StoreOperator',resourceId:i.userId,reason:i.reason,newValue:memo,userAgent:'DB owner: '+actor}});
    return {status:prior?'ALREADY_APPLIED':enrolling?'ENROLLED':'SUSPENDED',operationId:i.operationId,profile:i.profile};
  },{timeout:15000});
}
if(require.main===module)(async()=>{
  need(process.argv.length===3&&!process.stdin.isTTY);const kind=process.argv[2];let len=0;const bytes=[];
  for await(const b of process.stdin){len+=b.length;need(len<=4096);bytes.push(b);}
  const input=Buffer.concat(bytes);try{
    const i=JSON.parse(input.toString('utf8')),load=createRequire(join(process.cwd(),'package.json'));
    const {PrismaClient}=load('@prisma/client'),db=new PrismaClient({log:[]});
    try{console.log(JSON.stringify(await provisionOperator(db,load('./dist/lib/password.js'),i,kind)));}finally{await db.$disconnect();}
  }finally{input.fill(0);for(const b of bytes)b.fill(0);}
})().catch(()=>{console.error('Store operator change refused. No credentials or identity details are logged.');process.exitCode=1;});
module.exports={provisionOperator,validate,grants};
