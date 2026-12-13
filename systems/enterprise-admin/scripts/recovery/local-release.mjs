// Secure local single-store candidate. Never use the default development Compose alone.
import {randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath,readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {dirname,isAbsolute,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {collectIdentity,hostHealth,stopInstalled,InstallIdentityError,readWitness,resumeInstalled,writeWitness} from './local-release-identity.mjs';

const keys=['PH_OWNER','PH_RUNTIME','PH_ACCESS','PH_REFRESH'];
const product=fileURLToPath(new URL('../../',import.meta.url));
const repo=resolve(product,'../..');
const fail=msg=>{throw new Error(msg);};
const requireThat=(p,msg)=>{if(!p)fail(msg);};
export function locationArgs(i) {
  const names=['tenantId','storeId','locationId','code','name'];
  const id=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  requireThat(i && Object.keys(i).sort().join()===names.slice().sort().join() &&
    [i.tenantId,i.storeId,i.locationId].every(x=>typeof x==='string'&&id.test(x)) && i.tenantId===i.storeId &&
    [i.code,i.name].every(x=>typeof x==='string'&&x===x.trim()&&x.length>0&&x.length<=256&&!/[\x00-\x1f\x7f]/.test(x)), 'Invalid first location');
  return ['tenant_id='+i.tenantId,'store_id='+i.storeId,'location_id='+i.locationId,'location_code='+i.code,'location_name='+i.name];
}
export function checkKeys(k) {
  requireThat(k&&Object.keys(k).length===4&&keys.every(x=>typeof k[x]==='string'&&/^[a-f0-9]{64}$/.test(k[x])&&new Set(k[x]).size>=8)
    &&new Set(Object.values(k)).size===4,'Missing, reused or unsuitable installation secrets');
}
async function secretParent(p) {
  requireThat(isAbsolute(p)&&resolve(p)===p&&p!==repo&&!p.startsWith(repo+'/')&&process.getuid?.()>0,'Use a canonical secret path outside the Git checkout, as non-root');
  const par=dirname(p), st=await lstat(par);
  requireThat(await realpath(par)===par&&st.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077),'Secret parent must be private and owned (0700)');
}
async function generate(p) {
  await secretParent(p);
  const fd=await open(p,'wx',0o600);
  try {await fd.writeFile(JSON.stringify(Object.fromEntries(keys.map(k=>[k,randomBytes(32).toString('hex')]))));await fd.sync();}
  finally {await fd.close();}
}
async function readSecrets(p) {
  await secretParent(p);
  const fd=await open(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=await fd.stat();
    requireThat(s.isFile()&&s.nlink===1&&s.size<4096&&s.uid===process.getuid()&&!(s.mode&0o077),'Secret file must be private, regular and owned (0600)');
    const k=JSON.parse(await fd.readFile('utf8'));checkKeys(k);return k;
  } finally {await fd.close();}
}
export function verifyPlan(plan,k) {
  checkKeys(k);
  const s=plan?.services||{},url='http://127.0.0.1:18770',role='pharmacy_runtime';
  const expected=['admin-ui','backend','migrate','nginx','originals-init','pos-ui','postgres','runtime-grants'];
  requireThat(Object.keys(s).sort().join()===expected.join()&&plan.name==='pharmacy-rc1','Unexpected services or Compose project');
  const bindings=Object.entries(s).filter(([,v])=>v.ports?.length);
  requireThat(bindings.length===1&&bindings[0][0]==='nginx'&&s.nginx.ports.length===1&&
    s.nginx.ports[0].host_ip==='127.0.0.1'&&Number(s.nginx.ports[0].target)===80&&String(s.nginx.ports[0].published)==='18770','Non-loopback or extra published port');
  requireThat(Object.values(s).every(v=>!v.privileged&&v.network_mode!=='host'&&!v.pid&&!v.ipc),'Unexpected privileged configuration');
  const e=s.backend.environment, m=s.migrate.environment,r=s['runtime-grants'].environment;
  requireThat(e.DATABASE_URL==='postgresql://'+role+':'+k.PH_RUNTIME+'@postgres:5432/enterprise_admin'&&m.DATABASE_URL==='postgresql://admin:'+k.PH_OWNER+'@postgres:5432/enterprise_admin'&&
    r.PGUSER==='admin'&&r.PGPASSWORD===k.PH_OWNER&&r.PHARMACY_RUNTIME_PASSWORD===k.PH_RUNTIME&&
    s.postgres.environment.POSTGRES_PASSWORD===k.PH_OWNER&&e.JWT_ACCESS_SECRET===k.PH_ACCESS&&e.JWT_REFRESH_SECRET===k.PH_REFRESH,'Database/runtime secret separation failed');
  requireThat(e.NODE_ENV==='production'&&e.URL===url&&e.FRONTEND_URL===url&&e.CORS_ORIGIN===url,'Invalid web origin or mode');
  requireThat(!Object.values(s).some(v=>Object.entries(v.environment||{}).some(([n,val])=>
    ['PHARMACY_FINANCE_PROFILE','PHARMACY_RETURN_RELEASE_POLICY','PHARMACY_RECOVERY_GENERATION','PHARMACY_RECOVERY_READ_GRANTS'].includes(n)&&val!=null)),'No test policies or recovery overrides in normal setup');
  requireThat(e.PHARMACY_RECEIPT_ORIGINAL_ROOT==='/var/lib/pharmacy/originals'&&s.backend.user==='1000:1000'&&
    s.backend.volumes.length===1&&s.backend.volumes[0].type==='volume'&&s.backend.volumes[0].source==='originals'&&s.backend.volumes[0].target==='/var/lib/pharmacy'&&
    s.backend.depends_on['originals-init']?.condition==='service_completed_successfully'&&s.backend.depends_on['runtime-grants']?.condition==='service_completed_successfully','Original store/role prerequisites missing');
  requireThat(!/admin_dev_password|local_runtime_example|local-dev-(?:access|refresh)-secret/i.test(JSON.stringify(plan)),'A development credential survived Compose merge');
  return {plan:'PASS',endpoint:url,publishedDatabasePorts:0,imagesStarted:false};
}
export function credentialsEnv(k) {
  return {PATH:process.env.PATH,HOME:process.env.HOME,COMPOSE_DISABLE_ENV_FILE:'1',...k};
}
export const composeArgs=['--project-directory',product,'--project-name','pharmacy-rc1','-f',resolve(product,'docker-compose.yml'),'-f',resolve(product,'compose.rc1.yaml')];
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const [cmd,file,socket]=process.argv.slice(2);
    if(cmd==='init'&&process.argv.length===4){await generate(file);console.log('Created private installation secrets; keep an independent encrypted backup.');}
    else {
      requireThat(['check','start','resume','first-store','first-location','enroll-operator','suspend-operator','status','host-health','stop'].includes(cmd)&&isAbsolute(socket||'')&&process.argv.length===5,'Usage: init /private/keys.json OR check|start|resume|first-store|first-location|enroll-operator|suspend-operator|status|host-health|stop /private/keys.json /local/docker.sock');
      requireThat(!process.env.PHARMACY_RECOVERY_GENERATION&&!process.env.PHARMACY_RECOVERY_READ_GRANTS&&!process.env.PHARMACY_FINANCE_PROFILE&&!process.env.PHARMACY_RETURN_RELEASE_POLICY,'Do not use normal launch from a recovery or test policy context');
      const k=await readSecrets(file),env=credentialsEnv(k);
      const run=(args,piped=false)=>execFileSync('docker',['--host','unix://'+socket,'compose',...composeArgs,...args],
        {cwd:product,env,encoding:'utf8',maxBuffer:8*1024*1024,stdio:piped?['ignore','pipe','pipe']:['ignore','inherit','pipe']});
      const model=JSON.parse(run(['config','--format','json'],true));
      const plan=verifyPlan(model,k), witnessPath=file+'.installation';
      const engine=(args)=>execFileSync('docker',['--host','unix://'+socket,...args],{
        cwd:product,env,encoding:'utf8',timeout:20000,maxBuffer:1024*1024,stdio:['ignore','pipe','pipe'],
      }).trim();
      const collect=()=>collectIdentity({engine,model,cwd:resolve(product),
        configFiles:[resolve(product,'docker-compose.yml'),resolve(product,'compose.rc1.yaml')].join(','),key:k.PH_OWNER});
      if(cmd==='check')console.log(JSON.stringify(plan));
      else if(cmd==='start'){
        try{await lstat(witnessPath);fail('An installation witness already exists');}
        catch(e){if(e.code!=='ENOENT')throw e;}
        const prior=engine(['volume','ls','--format','{{.Name}}']);
        requireThat(!prior.split(/\r?\n/).some(n=>['pharmacy-rc1_pgdata','pharmacy-rc1_originals'].includes(n))&&
          !engine(['container','ls','--all','--quiet','--filter','label=com.docker.compose.project=pharmacy-rc1'])&&
          !engine(['network','ls','--format','{{.Name}}']).split(/\r?\n/).includes('pharmacy-rc1_default'),
          'Existing RC data: refuse automatic upgrade or failed-install overwrite');
        run(['up','-d','--build','--wait']);
        try{await writeWitness(witnessPath,(await collect()).witness);}
        catch(error){try{run(['stop']);}catch{/* original failure remains */}throw error;}
        console.log('Local stack healthy: '+plan.endpoint+' (not approval to operate).');}
      else if(cmd==='first-location'){
        const {witness,selected}=await collect();
        requireThat(witness===await readWitness(witnessPath)&&selected.every(x=>!x.active),'Stop the verified installation before location setup');
        requireThat(!process.stdin.isTTY,'Provide location document through protected stdin');
        const parts=[];let n=0;
        for await(const p of process.stdin){n+=p.length;requireThat(n<=4096,'Input too large');parts.push(p);}
        const input=Buffer.concat(parts), db=selected[0].id;
        try {
          const vars=locationArgs(JSON.parse(input.toString('utf8')));
          const sql=await readFile(resolve(product,'scripts/recovery/provision-first-location.sql'));
          try {
            engine(['start',db]);
            let ready=false;
            for(let tries=0;tries<60;tries++){
              if(engine(['container','inspect','--format','{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',db])==='healthy'){ready=true;break;}
              await wait(500);
            }
            requireThat(ready,'Database not ready');
            execFileSync('docker',['--host','unix://'+socket,'exec','-i',db,'psql','-X','-U','admin','-d','enterprise_admin',
              ...vars.flatMap(v=>['-v',v])],{cwd:product,env,input:sql,encoding:'utf8',maxBuffer:8192,timeout:30000,stdio:['pipe','pipe','pipe']});
          } finally {engine(['stop','--time','10',db]);}
          console.log('First location provisioned or verified; installation remains stopped.');
        } finally {input.fill(0);for(const p of parts)p.fill(0);}
      }
      else if(['first-store','enroll-operator','suspend-operator'].includes(cmd)){
        const operational=cmd!=='first-store';
        if(operational){
          const {witness,selected}=await collect();
          requireThat(witness===await readWitness(witnessPath)&&selected.every(x=>x.active),'Operator setup requires the known running installation');
        }
        requireThat(!process.stdin.isTTY,'Provide the setup credential document through protected stdin, never command arguments');
        const parts=[];let n=0;
        for await(const p of process.stdin){n+=p.length;requireThat(n<=4096,'Input too large');parts.push(p);}
        const input=Buffer.concat(parts);
        try {
          const mount=resolve(product,'scripts/recovery/first-store-admin.cjs')+':/app/first-store-admin.cjs:ro';
          const extra=operational?['--volume',resolve(product,'scripts/recovery/enroll-store-operator.cjs')+':/app/enroll-store-operator.cjs:ro']:[];
          const entry=operational?['/app/enroll-store-operator.cjs',cmd==='enroll-operator'?'ENROLL':'SUSPEND']:['/app/first-store-admin.cjs'];
          const result=execFileSync('docker',['--host','unix://'+socket,'compose',...composeArgs,'run','--rm','-T','--no-deps',
            '--volume',mount,...extra,'migrate','node',...entry],{cwd:product,env,input,encoding:'utf8',maxBuffer:8192,timeout:30000,stdio:['pipe','pipe','pipe']});
          const r=JSON.parse(result);
          if(operational){
            requireThat([cmd==='enroll-operator'?'ENROLLED':'SUSPENDED','ALREADY_APPLIED'].includes(r.status),'Unconfirmed operator change');
            console.log(JSON.stringify({status:r.status,operationId:r.operationId,profile:r.profile}));
          }else{requireThat(['CREATED','ALREADY_PROVISIONED'].includes(r.status)&&r.role==='LOCAL_SETUP_READER','Unconfirmed result');
          console.log('First store: '+r.status+'; minimal read-only setup login. No POS or financial permissions.');}
        } finally {input.fill(0);for(const p of parts)p.fill(0);}
      }
      else if(cmd==='resume'){
        // No starts until the actual configurations of all five containers have
        // passed preflight and equal the private fresh-install witness.
        await resumeInstalled({collect,expected:await readWitness(witnessPath),engine,wait});
        console.log('Resumed existing services; no migration, grant change, build or data replacement.');
      }
      else if(cmd==='host-health'){
        console.log((await hostHealth({collect,expected:await readWitness(witnessPath)})).join(','));
      }
      else if(cmd==='stop'){
        await stopInstalled({collect,expected:await readWitness(witnessPath),engine});
        console.log('Verified services stopped; named data volumes retained.');
      }
      else run(['ps']);
    }
  } catch(error) {
    if(error instanceof InstallIdentityError)console.error('Local RC identity check: '+error.code);
    console.error('Local RC action refused or failed. Verify private paths, local engine, Compose >=2.24.4, version/ports, private installation witness, and required distinct keys. No secret-bearing config or command output is printed.');
    process.exitCode=1;
  }
}
