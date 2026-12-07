// Synthetic GitHub-hosted CI only. Never print container output, environment,
// arguments, SQL, secrets, payloads, file names or connection strings.
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const services=['postgres','originals-init','migrate','runtime-grants','backend','admin-ui','pos-ui','nginx'];
const statuses=new Set(['created','running','paused','restarting','removing','exited','dead']);
const healths=new Set(['none','starting','healthy','unhealthy']);
export function safeState(value='') {
  const [status,exit,health]=value.trim().split('|');
  return {state:statuses.has(status)?status:'unknown',exit:/^(?:0|[1-9][0-9]{0,2})$/.test(exit)&&Number(exit)<256?Number(exit):null,
    health:healths.has(health)?health:'unknown'};
}
const signals={
  BOOTSTRAP_HELD:/NORMAL_DATABASE_BOOTSTRAP_BLOCKED/,
  CONFIG_REJECTED:/INVALID_CONFIGURATION/,
  ENGINE_MISSING:/Query Engine.+could not|Unable to require.+query_engine|could not locate the Query Engine/i,
  MODULE_MISSING:/Cannot find module|MODULE_NOT_FOUND/,
  FILE_DENIED:/permission denied|EACCES/i,
  FILE_MISSING:/No such file or directory|ENOENT/,
  MIGRATION_FAILED:/P(?:3009|3018)\b/,
  DB_UNREACHABLE:/P1001\b|connection refused/i,
  DB_AUTH:/P1000\b|password authentication failed/i,
  POSIX_SYNTAX:/syntax error|bad substitution/i,
  SETUP_RECONCILE:/PREEXISTING_SITE_NEEDS_RECONCILED_WRITER_CUTOVER|inventory projection or opening is unresolved/,
  ROLE_REJECTED:/runtime login must be unprivileged/,
  SQL_FAILURE:/psql:[^\n]*ERROR:/,
};
export const safeSignals=(value='')=>Object.entries(signals).filter(([,re])=>re.test(value)).map(([tag])=>tag);

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.platform!=='linux'||process.env.GITHUB_ACTIONS!=='true'||process.env.RUNNER_ENVIRONMENT!=='github-hosted'||
     process.env.GITHUB_EVENT_NAME!=='workflow_dispatch'||process.env.GITHUB_REPOSITORY!=='skydreamer0/startup'||
     !['/var/run/docker.sock','/run/docker.sock'].includes(process.argv[2]))process.exit(2);
  const read=args=>{try{return execFileSync('docker',['--host','unix://'+process.argv[2],...args],{
    encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:4000,maxBuffer:512*1024,
  }).trim();}catch{return '';}};
  for(const service of services){
    const id=read(['ps','--all','--quiet','--filter','label=com.docker.compose.project=pharmacy-rc1','--filter','label=com.docker.compose.service='+service]);
    if(!/^[a-f0-9]{12,64}$/.test(id)){console.log(JSON.stringify({service,state:'absent-or-ambiguous'}));continue;}
    const state=safeState(read(['inspect','--format','{{.State.Status}}|{{.State.ExitCode}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',id]));
    // Docker writes container stderr to the CLI stderr, not always stdout.
    let log='';
    if(state.exit!==0||state.health==='unhealthy'||state.state==='restarting')try{
      const {spawnSync}=await import('node:child_process');
      const x=spawnSync('docker',['--host','unix://'+process.argv[2],'logs','--tail','45',id],{encoding:'utf8',timeout:4000,maxBuffer:512*1024});
      log=(x.stdout??'')+'\n'+(x.stderr??'');
    }catch{/* explicitly no diagnostic output */}
    console.log(JSON.stringify({service,...state,signals:safeSignals(log)}));
  }
}
