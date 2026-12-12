import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {collectIdentity,resumeInstalled,services,project} from './local-release-identity.mjs';

const cwd=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const configFiles=[resolve(cwd,'docker-compose.yml'),resolve(cwd,'compose.rc1.yaml')].join(',');
const name=project+'_default', netId='a'.repeat(64), nginxFile=resolve(cwd,'nginx/nginx.conf');
const volumes=[['originals','/var/lib/pharmacy'],['pgdata','/var/lib/postgresql/data']];
const labels=entries=>Object.fromEntries(Object.entries({project,...entries}).map(([k,v])=>['com.docker.compose.'+k,v]));
const digest='1234567890abcdef'.repeat(4), projectBindings={'80/tcp':[{HostIp:'127.0.0.1',HostPort:'18770'}]};
function fixture(running=false){
  const model={services:{
    postgres:{environment:{POSTGRES_PASSWORD:'synthetic'},volumes:[{type:'volume',source:'pgdata',target:volumes[1][1]}]},
    backend:{user:'1000:1000',environment:{DATABASE_URL:'synthetic'},volumes:[{type:'volume',source:'originals',target:volumes[0][1]}]},
    nginx:{volumes:[{type:'bind',source:nginxFile,target:'/etc/nginx/conf.d/default.conf',read_only:true}]},
    'admin-ui':{},'pos-ui':{},
  }};
  const containers=services.map((n,i)=>{
    const labelsForService=labels({service:n,'container-number':'1',oneoff:'False','project.working_dir':cwd,'project.config_files':configFiles});
    const port=n==='nginx'?structuredClone(projectBindings):{};
    return {
      Id:String(i+1).repeat(64),Name:'/'+project+'-'+n+'-1',Image:'sha256:'+String(i+1).repeat(64),Created:'fixture',
      Config:{Labels:labelsForService,User:model.services[n].user,Env:Object.entries(model.services[n].environment??{}).map(([k,v])=>k+'='+v)},
      HostConfig:{NetworkMode:name,Privileged:false,PublishAllPorts:false,PidMode:'',IpcMode:'private',PortBindings:port,CapDrop:['ALL'],SecurityOpt:['no-new-privileges:true']},
      State:{Status:running?'running':'exited'},NetworkSettings:{Networks:{[name]:{NetworkID:running?netId:''}},Ports:running?port:null},
      Mounts:(model.services[n].volumes??[]).map(m=>({Type:m.type,Name:project+'_'+m.source,Source:m.source,Destination:m.target,RW:!m.read_only})),
    };
  });
  const network={Id:netId,Name:name,Driver:'bridge',Scope:'local',Labels:labels({network:'default'}),
    Containers:running?Object.fromEntries(containers.map(c=>[c.Id,{}])):{}};
  const volumeRecords=volumes.map(([k])=>({Name:project+'_'+k,Driver:'local',Scope:'local',Labels:labels({volume:k}),CreatedAt:'2026-12-07T10:01:00Z',Options:null}));
  const actions=[];
  function engine(args){
    if(args[0]==='container'&&args[2]==='--format')return 'healthy';
    if(args[1]==='inspect'){
      return JSON.stringify({container:containers,network:[network],volume:volumeRecords}[args[0]]);
    }
    actions.push(args);return '';
  }
  return {cont:containers,network,vols:volumeRecords,actions,engine,collect:()=>collectIdentity({engine,model,cwd,configFiles,key:digest})};
}
test('witness bounds the same known install across stop/resume without printing configuration',async()=>{
  assert.ok((await readFile(nginxFile)).length);
  const initial=fixture(true), later=fixture(), {witness}=await initial.collect();
  assert.match(witness,/^[0-9a-f]{64}$/);
  await resumeInstalled({engine:later.engine,collect:later.collect,expected:witness,wait:async()=>{}});
  assert.deepEqual(later.actions,later.cont.map(c=>['start',c.Id]));
});
test('unsafe actual inspection of even the last service blocks all starts',async()=>{
  const {witness}=await fixture(true).collect();
  for(const tamper of [
    f=>{f.cont[4].HostConfig.PortBindings['80/tcp'][0].HostIp='0.0.0.0';},
    f=>{f.cont[0].HostConfig.PortBindings={'5432/tcp':[{HostIp:'127.0.0.1',HostPort:'5432'}]};},
    f=>{f.cont[4].NetworkSettings.Networks.extra={NetworkID:'b'.repeat(64)};},
    f=>{f.network.Containers['c'.repeat(64)]={};},
    f=>{f.network.Id='b'.repeat(64);},
    f=>{f.cont[1].Mounts[0].Name='other-project_originals';},
    f=>{f.vols[0].CreatedAt='2026-12-07T10:02:00Z';},
    f=>{f.cont[4].Image='sha256:'+'e'.repeat(64);},
    f=>{f.cont[1].Config.Env=['DATABASE_URL=other'];},
    f=>{f.cont[1].Config.User='0';},
    f=>{f.cont[1].HostConfig.SecurityOpt=[];},
    f=>{f.cont[3].Id=f.cont[2].Id;},
    f=>{f.cont[4].Config.Labels['com.docker.compose.project.config_files']='/other/config';},
    f=>{f.cont.pop();},
  ]){
    const f=fixture();tamper(f);
    await assert.rejects(resumeInstalled({engine:f.engine,collect:f.collect,expected:witness,wait:async()=>{}}),
      /Installed RC identity missing or inconsistent/);
    assert.deepEqual(f.actions,[]);
  }
});
test('resume health failure stops only containers started by this invocation',async()=>{
  const f=fixture(true);f.cont.slice(1).forEach(c=>{c.State.Status='exited';c.NetworkSettings.Ports=null;});
  const {witness}=await f.collect(), id=f.cont[1].Id;
  const engine=args=>args[0]==='container'&&args[2]==='--format'&&args.at(-1)===id?'exited':f.engine(args);
  await assert.rejects(resumeInstalled({engine,collect:f.collect,expected:witness,wait:async()=>{}}));
  assert.deepEqual(f.actions,[['start',id],['stop','--time','10',id]]);
});

test('operator diagnostics distinguish inspect states without side effects; stop only verified IDs',async()=>{
  const {hostHealth,stopInstalled}=await import('./local-release-identity.mjs');
  const f=fixture(true);
  for(const [i,h] of ['healthy','starting',undefined,'unhealthy','healthy'].entries()){
    if(h)f.cont[i].State.Health={Status:h};
  }
  f.cont[4].State.Status='exited';f.cont[4].NetworkSettings.Ports=null;
  const {witness:expected}=await f.collect();
  assert.deepEqual(await hostHealth({collect:f.collect,expected}),['HEALTHY','STARTING','RUNNING_NO_PROBE','UNHEALTHY','STOPPED']);
  assert.deepEqual(f.actions,[]);
  await assert.rejects(stopInstalled({collect:f.collect,expected:'0'.repeat(64),engine:f.engine}),e=>e.code==='WITNESS');
  assert.deepEqual(f.actions,[]);
  await stopInstalled({collect:f.collect,expected,engine:f.engine});
  assert.deepEqual(f.actions,[...f.cont.slice(0,4)].reverse().map(c=>['stop','--time','10',c.Id]));
});
