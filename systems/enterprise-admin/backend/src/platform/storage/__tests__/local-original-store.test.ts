import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, readdir, rm, symlink, writeFile, unlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalOriginalStore } from '../local-original-store';

describe.skipIf(typeof process.getuid !== 'function')('private local evidence originals (synthetic bytes)',()=>{
 let root:string; let store:LocalOriginalStore;
 const ref={tenantId:'TEST-A',storeId:'primary',revisionId:randomUUID()};
 const data=Buffer.from('synthetic immutable original');
 beforeEach(async()=>{root=await mkdtemp(join(await realpath(tmpdir()),'ar14-'));store=await LocalOriginalStore.open(root,1024);});
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});
 it('recovers across service restart, verifies bytes/hash and cannot overwrite the revision',async()=>{
  const saved=await store.put(ref,data);
  const reopened=await LocalOriginalStore.open(root,1024);
  expect(await reopened.read(ref,saved)).toEqual(data);
  expect(await reopened.put(ref,Buffer.from(data))).toEqual(saved);
  await expect(reopened.put(ref,Buffer.from('different'))).rejects.toThrow('INTEGRITY');
  expect(await reopened.read(ref,saved)).toEqual(data);
  expect(await readdir(root)).toHaveLength(1);
 });
 it('two same-reference writers publish at most one distinct body and clean staging',async()=>{
  const two=[data,Buffer.from('other')];const results=await Promise.allSettled(two.map(b=>store.put(ref,b)));
  const winners=results.map((r,i)=>r.status==='fulfilled'?i:-1).filter(i=>i>=0);
  expect(winners).toHaveLength(1);
  const index=winners[0], result=results[index];if(result.status!=='fulfilled') throw Error('missing winner');
  expect(await store.read(ref,result.value)).toEqual(two[index]);expect(await readdir(root)).toHaveLength(1);
 });
 it('survives process termination after publish; two processes cannot replace each other',async()=>{
  const children=Array.from({length:2},()=>fork(require.resolve('./original-writer.ts'),[],{execArgv:['--import','tsx'],
   env:{...process.env,AR14_OWNED_ROOT:root},stdio:['ignore','ignore','inherit','ipc']}));
  const exits=children.map(child=>once(child,'exit'));
  const ready=children.map((child,i)=>Promise.race([once(child,'message'),exits[i].then(()=>{throw Error('test writer exited')})]));
  try{
   await Promise.all(ready);
   const cases=['first synthetic object','second synthetic object'];
   const results=children.map((child,i)=>{
    const result=once(child,'message');child.send({ref,synthetic:cases[i]});return result;
   });
   const messages=(await Promise.all(results)).map(v=>v[0]);
   expect(messages.filter(m=>m.ok)).toHaveLength(1);
   const index=messages.findIndex(m=>m.ok);
   for(const child of children) child.kill('SIGKILL');
   await Promise.all(exits);
   const reopened=await LocalOriginalStore.open(root,1024);
   expect(await reopened.read(ref,messages[index].digest)).toEqual(Buffer.from(cases[index]));
   expect(await readdir(root)).toHaveLength(1);
  }finally{
   for(const child of children) child.kill('SIGKILL');
   await Promise.all(exits);
  }
 },15_000);
 it('never shares same-hash originals across owner, store or revision',async()=>{
  const saved=await store.put(ref,data);
  for(const other of [{...ref,tenantId:'B'},{...ref,storeId:'B'},{...ref,revisionId:randomUUID()}]){
   await expect(store.read(other,saved)).rejects.toThrow('NOT_FOUND');
   expect(await store.put(other,data)).toEqual(saved);
  }
  expect(await readdir(root)).toHaveLength(4);
 });
 it('rejects unbounded or damaged originals and non-private roots; no writable path from ref',async()=>{
  for(const bytes of [Buffer.alloc(0),Buffer.alloc(1025)]) await expect(store.put(ref,bytes)).rejects.toThrow('SIZE');
  await expect(store.put({...ref,revisionId:'../not-an-id'},data)).rejects.toThrow('REFERENCE');
  const own=await store.put(ref,data),file=join(root,(await readdir(root))[0]);
  await writeFile(file,Buffer.alloc(data.length));
  await expect(store.read(ref,own)).rejects.toThrow('INTEGRITY');
  await unlink(file);await symlink(join(root,'missing'),file);
  await expect(store.read(ref,own)).rejects.toThrow();
  await expect(store.read(ref,{...own,byteLength:2**32})).rejects.toThrow('DIGEST');
  await chmod(root,0o755);await expect(LocalOriginalStore.open(root,1024)).rejects.toThrow('NOT_PRIVATE');
 });
});
