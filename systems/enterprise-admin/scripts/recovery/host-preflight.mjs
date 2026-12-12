// Read-only environment diagnosis. Never use the ambient DOCKER_HOST/context.
import {execFileSync} from 'node:child_process';
import {lstat} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
export async function preflight(socket,{stat=lstat,run=(args)=>execFileSync('docker',args,{
  encoding:'utf8',timeout:4000,maxBuffer:8192,stdio:['ignore','pipe','pipe'],
  env:{HOME:process.env.HOME,PATH:process.env.PATH},
}).trim()}={}){
  if(typeof socket!=='string'||!isAbsolute(socket)||resolve(socket)!==socket||
    /[\x00-\x1f\x7f]/.test(socket))return 'INVALID_SOCKET';
  try{run(['--version']);}catch(e){return e.code==='ENOENT'?'NO_CLI':'CLI_ERROR';}
  try{const s=await stat(socket);if(!s.isSocket())return 'INVALID_SOCKET';}catch{return 'SOCKET_UNAVAILABLE';}
  const args=['--host','unix://'+socket];
  try{if(!run([...args,'version','--format','{{.Server.Version}}']))return 'ENGINE_UNAVAILABLE';}catch{return 'ENGINE_UNAVAILABLE';}
  let value;
  try{value=run([...args,'compose','version','--short']);}catch{return 'NO_COMPOSE';}
  const v=/^v?(\d+)\.(\d+)\.(\d+)(?:[+][\w.-]+)?$/.exec(value);
  if(!v)return 'COMPOSE_UNVERIFIED';
  const [major,minor,patch]=v.slice(1).map(Number);
  return major>2||(major===2&&(minor>24||(minor===24&&patch>=4)))?'ENGINE_READY':'COMPOSE_TOO_OLD';
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const outcome=await preflight(process.argv.length===3?process.argv[2]:null);
  console.log(outcome);if(outcome!=='ENGINE_READY')process.exitCode=1;
}
