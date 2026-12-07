'use strict';
// Owner-side first tenant initialization only. Never starts a server, grants business permissions,
// prints credentials, resets an existing password, or opens the active application's .env file.
const {createRequire}=require('node:module');
const {join}=require('node:path');
const {randomUUID}=require('node:crypto');
const allowed=['adminEmail','adminId','adminName','password','storeName','tenantId'];
const rights=['read:roles','read:users'],roleName='LOCAL_SETUP_READER';
const v4=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ensure=(ok)=>{if(!ok)throw Error('First-store initialization refused');};
function cleanInput(a){
  ensure(a&&Object.keys(a).sort().join()===allowed.join()&&v4.test(a.tenantId)&&v4.test(a.adminId)&&a.adminId!==a.tenantId);
  for(const n of [a.storeName,a.adminName])ensure(typeof n==='string'&&n.trim()===n&&n.length>0&&n.length<=100&&!/[\x00-\x1f\x7f]/.test(n));
  ensure(typeof a.adminEmail==='string'&&a.adminEmail===a.adminEmail.toLowerCase()&&a.adminEmail.length<=254&&
    /^[^@\s\x00-\x1f]+@[^@\s\x00-\x1f]+\.[^@\s\x00-\x1f]+$/.test(a.adminEmail)&&a.adminEmail!=='admin@system.local');
  ensure(typeof a.password==='string'&&a.password.length>=16&&a.password.length<=128&&!/[\x00-\x1f\x7f]/.test(a.password)&&
    !/admin@123|change[-_ ]?me|password|example|replace[-_ ]?with|default.?pass/i.test(a.password)&&
    a.password!==a.adminEmail&&new Set(a.password).size>=7);
}
async function provision(prisma,crypto,input){
  cleanInput(input);
  ensure(process.env.PHARMACY_RECOVERY_GENERATION===undefined&&process.env.PHARMACY_RECOVERY_READ_GRANTS===undefined);
  const {tenantId,adminId,storeName,adminName,adminEmail,password}=input;
  const gate=async tx=>{
    const [r]=await tx.$queryRaw`SELECT d.datdba=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)
      AND NOT coalesce(starts_with(pg_catalog.shobj_description(d.oid,'pg_database'),'pharmacy-recovery-hold'),false) AS allowed
      FROM pg_catalog.pg_database d WHERE d.datname=current_database()`;ensure(r?.allowed===true);
  };
  await gate(prisma);
  // Hash in the same product helper as the login endpoint, not in SQL, shell argv, or
  // the application log. Never distribute a fixed account/password or reuse the demo seed.
  const digest=await crypto.hashPassword(password);
  return prisma.$transaction(async tx=>{
    await tx.$executeRaw`SET LOCAL lock_timeout='8s'`;await tx.$executeRaw`SET LOCAL row_security=off`;
    await tx.$executeRaw`LOCK TABLE public.tenants,public.stores,public.users,public.roles,public.store_memberships,
      public.user_roles,public.role_permissions,public.permissions IN SHARE ROW EXCLUSIVE MODE`;
    await gate(tx);
    const [writer]=await tx.$queryRaw`SELECT EXISTS(SELECT FROM public.inventory_writer_cutover WHERE generation=2) AS active`;
    ensure(writer?.active===true);
    let result='CREATED';
    if(await tx.tenant.count()===0){
      ensure(await tx.user.count()===0&&await tx.role.count()===0&&await tx.store.count()===0);
      await tx.tenant.create({data:{id:tenantId,name:storeName,slug:'default'}}); // ordinary product trigger provisions primary store
      const role=await tx.role.create({data:{id:randomUUID(),tenantId,name:roleName,isSystem:true}});
      for(const r of rights){
        const [action,resource]=r.split(':');
        const p=await tx.permission.upsert({where:{action_resource:{action,resource}},create:{action,resource},update:{}});
        await tx.rolePermission.create({data:{roleId:role.id,permissionId:p.id}});
      }
      await tx.user.create({data:{id:adminId,email:adminEmail,fullName:adminName,tenantId,passwordHash:digest}});
      await tx.userRole.create({data:{tenantId,userId:adminId,roleId:role.id}});
    }else{result='ALREADY_PROVISIONED';}
    // Refuse to adopt an ambiguous/changed installation or silently add grants later.
    ensure(await tx.tenant.count()===1&&await tx.user.count()===1&&await tx.role.count()===1&&await tx.store.count()===1);
    const tenant=await tx.tenant.findUnique({where:{id:tenantId}}),user=await tx.user.findUnique({where:{id:adminId},include:{
      userRoles:{include:{role:{include:{rolePermissions:{include:{permission:true}}}}}}}});
    ensure(tenant?.slug==='default'&&tenant?.name===storeName&&tenant.plan==='free'&&user?.email===adminEmail&&user.tenantId===tenantId&&
      user.fullName===adminName&&user.status==='active'&&!user.deletedAt&&!user.employeeCode&&user.userRoles.length===1);
    const role=user.userRoles[0].role,grants=role.rolePermissions.map(r=>r.permission.action+':'+r.permission.resource).sort();
    ensure(role.name===roleName&&role.tenantId===tenantId&&role.isSystem&&!role.deletedAt&&grants.join()===rights.join());
    ensure(await tx.store.count({where:{id:tenantId,tenantId,archivedAt:null}})===1 &&
      await tx.storeMembership.count({where:{tenantId,storeId:tenantId,userId:adminId,revokedAt:null}})===1);
    ensure(await crypto.verifyPassword(user.passwordHash,password));
    return {status:result,role:roleName,permissions:rights,posEnabled:false,policyEnabled:false};
  },{isolationLevel:'ReadCommitted',timeout:15000});
}
async function input(stream){
  ensure(!stream.isTTY);let length=0;const parts=[];
  for await(const b of stream){length+=b.length;ensure(length<=4096);parts.push(b);}
  const bytes=Buffer.concat(parts);try{return JSON.parse(bytes.toString('utf8'));}finally{bytes.fill(0);for(const b of parts)b.fill(0);}
}
if(require.main===module){
  // Current working directory is the existing built backend image /app.
  (async()=>{ensure(process.argv.length===2);const p=await input(process.stdin);
    const load=createRequire(join(process.cwd(),'package.json')), {PrismaClient}=load('@prisma/client');
    const crypto=load('./dist/lib/password.js'), db=new PrismaClient({log:[]});try{
      console.log(JSON.stringify(await provision(db,crypto,p)));
    }finally{await db.$disconnect();}
  })().catch(()=>{console.error('First-store setup refused. Check owner identity, fresh store, exact inputs, password policy and Recovery Hold. No user record, password, connection or SQL details are printed.');process.exitCode=1;});
}
module.exports={provision,cleanInput};
