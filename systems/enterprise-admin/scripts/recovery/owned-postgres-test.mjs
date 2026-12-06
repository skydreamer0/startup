// Native acceptance helper. No caller-provided databases, passwords, network ports or real attachments.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const exec=promisify(execFile);
const backend=fileURLToPath(new URL('../../backend/',import.meta.url));
export const testEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('PG')&&!k.startsWith('PHARMACY_')&&k!=='DATABASE_URL'));
export async function isolated(bin,fn) {
  assert.ok(isAbsolute(bin) && process.getuid?.()>0);
  const base=await mkdtemp(join(await realpath(process.env.PHARMACY_QA_TMPDIR||tmpdir()),'phrc-'));
  const data=[];
  const run=async(tool,args,extra={})=>(await exec(join(bin,tool),args,{env:{...testEnv,...extra},timeout:60000,maxBuffer:4*1024*1024,encoding:'utf8'})).stdout.trim();
  try {
    async function cluster(label) {
      assert.match(label,/^[a-z]{1,8}$/);
      const s=join(base,label),d=join(s,'db');
      assert.ok(s.length<=84 && /^\/[a-zA-Z0-9._/-]+$/.test(s),'Use short canonical PHARMACY_QA_TMPDIR');
      await mkdir(s,{mode:0o700});
      await run('initdb',['-D',d,'-U','fixture_owner','--auth-local=trust','--auth-host=reject','--no-locale','-E','UTF8']);
      data.push(d);
      await run('pg_ctl',['-D',d,'-l',join(s,'pg.log'),'-w','-t','15','-o',"-h '' -k "+s,'start']);
      const args=['-h',s,'-p','5432','-U','fixture_owner'];
      const sql=(db,statement)=>run('psql',[...args,'-XqAt','-v','ON_ERROR_STOP=1','-d',db,'-c',statement]);
      assert.equal(await sql('postgres','SHOW listen_addresses'),'');
      const migrate=async(db,schema=join(backend,'prisma/schema.prisma'))=>{
        // An existing exact locked Prisma may be supplied by an alternate checkout; no package install.
        const cli=process.env.PHARMACY_TEST_PRISMA_CLI||join(backend,'node_modules/prisma/build/index.js');
        await exec(process.execPath,[cli,'migrate','deploy','--schema',schema],{cwd:backend,
          env:{...testEnv,CHECKPOINT_DISABLE:'1',PRISMA_HIDE_UPDATE_MESSAGE:'1',DATABASE_URL:'postgresql://fixture_owner@localhost/'+db+'?host='+encodeURIComponent(s)},
          timeout:90000,maxBuffer:4*1024*1024});
      };
      return {s,args,sql,run,migrate,create:db=>run('createdb',[...args,'-T','template0',db])};
    }
    return await fn({cluster,base,backend});
  } finally {
    // Only the clusters created above are eligible for stopping. Do not remove data if stopping fails.
    for(const d of data.reverse()) {
      try {await access(join(d,'postmaster.pid'));} catch(e){if(e.code==='ENOENT') continue; throw e;}
      await run('pg_ctl',['-D',d,'-w','-t','15','-m','fast','stop']);
    }
    await rm(base,{recursive:true,force:true});
  }
}
