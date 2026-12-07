// Build a source-deployment package from tracked objects at one immutable SHA only.
// Does not read/install local business data, Docker volumes, repo .env or untracked files.
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {link,lstat,open,realpath,unlink} from 'node:fs/promises';
import {once} from 'node:events';
import {join,isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {sourceKitGzip} from './source-kit-gzip.mjs';
const [sha,dest]=process.argv.slice(2),scope='systems/enterprise-admin',repo=fileURLToPath(new URL('../../../../',import.meta.url));
if(process.argv.length!==4||!/^[0-9a-f]{40}$/.test(sha)||!isAbsolute(dest)||await realpath(dest)!==dest)throw Error('Full commit SHA and an existing canonical local artifact directory are required');
const st=await lstat(dest);if(!st.isDirectory()||st.uid!==process.getuid?.()||(st.mode&0o022))throw Error('Unsafe output parent');
const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
if(git('rev-parse','--verify',sha+'^{commit}')!==sha)throw Error('Commit missing');
git('cat-file','-e',sha+':'+scope+'/compose.rc1.yaml');
// No local attributes may override the immutable checkout's archived file selection.
// A frozen target without the operator companion manifest keeps its historical bytes.
const toolPolicy=scope+'/scripts/recovery/source-kit-ocr-files.txt';
const ocrFiles=['README.md','VisionOCR.swift','prepare_review.py'].map(f=>'scripts/ocr-evaluation/vision/'+f);
let companion=[];
if(git('ls-tree','--name-only',sha,'--',toolPolicy)){
 if(git('show',sha+':'+toolPolicy)!==ocrFiles.join('\n'))throw Error('Unreviewed operator OCR archive manifest');
 for(const file of ocrFiles)if(!git('ls-tree',sha,'--',file).startsWith('100644 blob '))throw Error('Missing operator OCR file');
 companion=ocrFiles;
}
const attr=resolve(repo,git('rev-parse','--git-path','info/attributes'));
try {await lstat(attr);throw Error('Repository-local archive attributes are not supported');}
catch(error){if(error.code!=='ENOENT')throw error;}
const name='pharmacy-rc1-'+sha, out=join(dest,name+'-v2.tar.gz'),tmp=join(dest,'.phrc-'+randomUUID()+'.tmp');
const fd=await open(tmp,'wx',0o600);
try {
 // Keep operator packaging separate from historical evidence and example credentials.
 const excludes=['infrastructure/verification','.env.production.example'].map(path=>':(exclude)'+scope+'/'+path);
 const source=spawn('git',['-C',repo,'-c','tar.umask=0002','-c',
   'core.attributesFile='+(process.platform==='win32'?'NUL':'/dev/null'),
   'archive','--format=tar','--prefix='+name+'/',sha,'--',
   scope,'LICENSE','THIRD_PARTY_NOTICES.md',...companion,...excludes],
   {env:{...process.env,GIT_ATTR_NOSYSTEM:'1'},stdio:['ignore','pipe','pipe']});
 source.stderr.resume();
 const exit=once(source,'close'), hash=createHash('sha256'), tarHash=createHash('sha256');
 let bytes=0,tarBytes=0;
 try {
   const tarStats=new Transform({transform(b,_,cb){tarHash.update(b);tarBytes+=b.length;cb(null,b);}});
   const stats=new Transform({transform(b,_,cb){hash.update(b);bytes+=b.length;cb(null,b);}});
   // An independently opened fd avoids writable-stream close races before fsync.
   await pipeline(source.stdout,tarStats,sourceKitGzip,stats,(await import('node:fs')).createWriteStream(tmp,{flags:'r+'}));
   if((await exit)[0]!==0)throw Error('Archive failed');
   await fd.sync();await link(tmp,out);
   console.log(JSON.stringify({sourceSha:sha,kind:'source-deployment-package',format:'canonical-gzip-v2',
     file:out,bytes,sha256:hash.digest('hex'),tarBytes,tarSha256:tarHash.digest('hex')}));
 } finally {if(source.exitCode===null)source.kill();}
} finally {await fd.close();await unlink(tmp);}
