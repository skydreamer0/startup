// Installation witness, not a security boundary against the trusted Docker administrator.
import {createHmac,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';

export const project='pharmacy-rc1';
export const services=['postgres','backend','admin-ui','pos-ui','nginx'];
const volumeKeys=['originals','pgdata'];
const label=(x,k)=>x?.Labels?.['com.docker.compose.'+k];
const idPattern=/^[a-f0-9]{64}$/;
const codes=new Set(['INSPECT','TOPOLOGY','PROJECT','PRIVILEGES','MEMBERSHIP','PORTS','VOLUMES','ENVIRONMENT','NGINX_BIND','WITNESS','HEALTH']);
export class InstallIdentityError extends Error {
  constructor(code){super('Installed RC identity missing or inconsistent');this.code=codes.has(code)?code:'INSPECT';}
}
const ensure=(ok,code)=>{if(!ok)throw new InstallIdentityError(code);};
const equal=(a,b)=>canonical(a)===canonical(b);
function canonical(value){
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
const inspect=(engine,args,count)=>{
  const x=JSON.parse(engine(args));
  ensure(Array.isArray(x)&&x.length===count);
  return x;
};
const networkName=project+'_default';
const volumeName=k=>project+'_'+k;
const binding={'80/tcp':[{HostIp:'127.0.0.1',HostPort:'18770'}]};
function checkMounts(c,expected){
  const observed=c.Mounts.map(m=>[m.Type,m.Type==='volume'?m.Name:m.Source,m.Destination,m.RW]);
  const planned=(expected.volumes??[]).map(m=>[m.type,m.type==='volume'?volumeName(m.source):m.source,m.target,!m.read_only]);
  ensure(equal(observed.sort(),planned.sort()),'VOLUMES');
}
export async function collectIdentity({engine,model,cwd,configFiles,key}) {
  const names=services.map(n=>project+'-'+n+'-1');
  // Select by unique exact names, then verify IDs and labels; never start by name.
  const all=inspect(engine,['container','inspect',...names],services.length);
  const net=inspect(engine,['network','inspect',networkName],1)[0];
  ensure(net.Name===networkName&&idPattern.test(net.Id)&&net.Driver==='bridge'&&net.Scope==='local'&&
    label(net,'project')===project&&label(net,'network')==='default','TOPOLOGY');
  const vols=inspect(engine,['volume','inspect',...volumeKeys.map(volumeName)],volumeKeys.length);
  for(const [i,k] of volumeKeys.entries()){
    const v=vols[i];ensure(v.Name===volumeName(k)&&v.Driver==='local'&&v.Scope==='local'&&
      label(v,'project')===project&&label(v,'volume')===k&&typeof v.CreatedAt==='string'&&
      Number.isFinite(Date.parse(v.CreatedAt))&&Object.keys(v.Options??{}).length===0,'VOLUMES');
  }
  // A foreign, ambiguous or extra running container may not share this network.
  const ids=all.map(c=>c.Id);
  ensure(new Set(ids).size===services.length&&ids.every(id=>typeof id==='string'&&idPattern.test(id))&&
    Object.keys(net.Containers??{}).every(id=>ids.includes(id)),'MEMBERSHIP');
  const selected=[];
  for(const [i,c] of all.entries()){
    const service=services[i], servicePlan=model.services[service], host=c.HostConfig, settings=c.NetworkSettings, conf=c.Config;
    ensure(c.Name==='/'+names[i]&&/^sha256:[a-f0-9]{64}$/.test(c.Image)&&
      label(conf,'project')===project&&label(conf,'service')===service&&label(conf,'container-number')==='1'&&
      label(conf,'oneoff')==='False'&&label(conf,'project.working_dir')===cwd&&
      label(conf,'project.config_files')===configFiles,'PROJECT');
    ensure(['running','exited','created'].includes(c.State?.Status)&&host&&settings&&
      host.NetworkMode===networkName&&!host.Privileged&&!host.PublishAllPorts&&
      (host.PidMode===''||host.PidMode==='private')&&
      (host.IpcMode===''||host.IpcMode==='private'||host.IpcMode==='shareable'),'PRIVILEGES');
    ensure(service!=='backend'||conf.User===servicePlan.user&&
      (host.CapDrop??[]).includes('ALL')&&(host.SecurityOpt??[]).includes('no-new-privileges:true'),'PRIVILEGES');
    const attached=settings.Networks??{};
    // Docker may clear the endpoint ID when stopped, but must retain the exact configured network.
    ensure(equal(Object.keys(attached),[networkName])&&
      (attached[networkName]?.NetworkID===net.Id||c.State.Status!=='running'&&!attached[networkName]?.NetworkID),'MEMBERSHIP');
    const expectedPorts=service==='nginx'?binding:{};
    ensure(equal(host.PortBindings??{},expectedPorts),'PORTS');
    const runtimeBindings=Object.fromEntries(Object.entries(settings.Ports??{}).filter(([,value])=>value!==null));
    ensure(equal(runtimeBindings,c.State.Status==='running'?expectedPorts:{})||
      c.State.Status!=='running'&&equal(runtimeBindings,expectedPorts),'PORTS');
    ensure(Array.isArray(c.Mounts));checkMounts(c,servicePlan);
    const runningEnv=conf.Env??[];
    ensure(Array.isArray(runningEnv)&&Object.entries(servicePlan.environment??{}).every(([name,value])=>{
      const entries=runningEnv.filter(x=>x.startsWith(name+'='));
      return value==null?entries.length===0:equal(entries,[name+'='+value]);
    }),'ENVIRONMENT');
    ensure(!runningEnv.some(x=>/^PHARMACY_(?:FINANCE_PROFILE|RETURN_RELEASE_POLICY|RECOVERY_GENERATION|RECOVERY_READ_GRANTS)=/.test(x)),'ENVIRONMENT');
    const active=c.State.Status==='running', raw=c.State.Health?.Status;
    const health=!active?'STOPPED':raw==null?'RUNNING_NO_PROBE':
      raw==='healthy'?'HEALTHY':raw==='starting'?'STARTING':raw==='unhealthy'?'UNHEALTHY':'UNKNOWN';
    selected.push({id:c.Id,active,health});
  }
  // Keep only a key-authenticated digest on disk. Inspect data (env, bind paths,
  // immutable container settings, network ID, volume metadata) stays in memory.
  const productionConfig=model.services.nginx.volumes.find(v=>v.target==='/etc/nginx/conf.d/default.conf');
  ensure(productionConfig?.type==='bind'&&productionConfig.read_only===true,'NGINX_BIND');
  const nginx=await open(productionConfig.source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let nginxText;
  try{
    const s=await nginx.stat();
    ensure(s.isFile()&&s.size>0&&s.size<65536,'NGINX_BIND');
    nginxText=await nginx.readFile('utf8');
  }finally{await nginx.close();}
  const staticIdentity={cwd,configFiles,model,nginxText,network:net.Id,vols:vols.map(v=>({
    name:v.Name,created:v.CreatedAt,driver:v.Driver,mountpoint:v.Mountpoint,labels:v.Labels,options:v.Options,
  })),containers:all.map(c=>({
    id:c.Id,image:c.Image,created:c.Created,config:c.Config,host:c.HostConfig,mounts:c.Mounts,
  }))};
  const witness=createHmac('sha256',Buffer.from(key,'hex')).update('pharmacy-rc1.install.v1\0')
    .update(canonical(staticIdentity)).digest('hex');
  return {selected,witness};
}
export async function writeWitness(path,witness){
  ensure(idPattern.test(witness));
  const file=await open(path,'wx',0o600);
  try{await file.writeFile(witness+'\n');await file.sync();}
  finally{await file.close();}
}
export async function readWitness(path){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=await file.stat();
    ensure(s.isFile()&&s.nlink===1&&s.size===65&&s.uid===process.getuid?.()&&!(s.mode&0o077));
    const text=await file.readFile('utf8');
    ensure(/^[0-9a-f]{64}\n$/.test(text));return text.trimEnd();
  }finally{await file.close();}
}
async function verifiedSelection(collect,expected) {
  const {selected,witness}=await collect();
  ensure(idPattern.test(expected)&&idPattern.test(witness)&&
    timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(witness,'hex')),'WITNESS');
  return selected;
}
export async function hostHealth({collect,expected}){
  const selected=await verifiedSelection(collect,expected);
  return selected.map(x=>x.health);
}
export async function stopInstalled({collect,expected,engine}){
  const selected=await verifiedSelection(collect,expected);
  for(const {id,active} of selected.slice().reverse()){
    if(active)engine(['stop','--time','10',id]);
  }
}
export async function resumeInstalled({collect,expected,engine,wait,timeout=75000}) {
  const selected=await verifiedSelection(collect,expected);
  const started=[];
  try{
    for(const {id,active} of selected){
      if(!active){
        // Track the verified ID even if the start acknowledgement is lost.
        started.push(id); engine(['start',id]);
      }
      const end=Date.now()+timeout;
      let status;
      do{
        status=engine(['container','inspect','--format','{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',id]);
        if(status==='healthy'||status==='running')break;
        if(status==='exited'||status==='dead')break;
        await wait(400);
      }while(Date.now()<end);
      ensure(status==='healthy'||status==='running','HEALTH');
    }
  }catch(error){
    for(const id of started.reverse()){try{engine(['stop','--time','10',id]);}catch{/* original failure remains */}}
    throw error;
  }
}
