// Build a source-deployment package from tracked objects at one immutable SHA only.
// Does not read/install local business data, Docker volumes, repo .env or untracked files.
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {link,lstat,open,realpath,unlink} from 'node:fs/promises';
import {once} from 'node:events';
import {join,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';
const [sha,dest]=process.argv.slice(2),scope='systems/enterprise-admin',repo=fileURLToPath(new URL('../../../../',import.meta.url));
if(process.argv.length!==4||!/^[0-9a-f]{40}$/.test(sha)||!isAbsolute(dest)||await realpath(dest)!==dest)throw Error('Full commit SHA and an existing canonical local artifact directory are required');
const st=await lstat(dest);if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o022))throw Error('Unsafe output parent');
const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
if(git('rev-parse','--verify',sha+'^{commit}')!==sha)throw Error('Commit missing');
git('cat-file','-e',sha+':'+scope+'/compose.rc1.yaml');
const name='pharmacy-rc1-'+sha, out=join(dest,name+'.tar.gz'),tmp=join(dest,'.phrc-'+randomUUID()+'.tmp');
const fd=await open(tmp,'wx',0o600);
try {
 // Keep operator packaging separate from historical evidence and example credentials.
 const excludes=['infrastructure/verification','.env.production.example'].map(path=>':(exclude)'+scope+'/'+path);
 const source=spawn('git',['-C',repo,'archive','--format=tar','--prefix='+name+'/',sha,'--',
   scope,'LICENSE','THIRD_PARTY_NOTICES.md',...excludes],{stdio:['ignore','pipe','pipe']});
 source.stderr.resume();
 const exit=once(source,'close');const hash=createHash('sha256');let bytes=0;
 try {
   const stats=new Transform({transform(b,_,cb){hash.update(b);bytes+=b.length;cb(null,b);}});
   // An independently opened fd avoids writable-stream close races before fsync.
   await pipeline(source.stdout,createGzip({level:9}),stats,(await import('node:fs')).createWriteStream(tmp,{flags:'r+'}));
   if((await exit)[0]!==0)throw Error('Archive failed');
   await fd.sync();await link(tmp,out);
   console.log(JSON.stringify({sourceSha:sha,kind:'source-deployment-package',file:out,bytes,sha256:hash.digest('hex')}));
 } finally {if(source.exitCode===null)source.kill();}
} finally {await fd.close();await unlink(tmp);}
