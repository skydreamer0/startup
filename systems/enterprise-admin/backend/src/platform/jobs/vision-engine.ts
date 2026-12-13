import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Binding } from './ocr-jobs';
import { readReview, type Review } from './ocr-review';

export interface LocalOcr {
  binarySha256: string;
  recognize(bytes: Buffer, source: Binding, signal: AbortSignal): Promise<Review>;
}

const parser = resolve(__dirname,'../../../../../../scripts/ocr-evaluation/vision/prepare_review.py');
const parserSha256 = '4bea8ef697089656f3b44c08a0264badf9fa254d541ad2610b37c4caf92c460c';
const unavailable = () => new Error('Local OCR unavailable');

async function verifiedFile(file:string, digest:string) {
  if (!isAbsolute(file) || await realpath(file)!==file || !/^[a-f0-9]{64}$/.test(digest)) throw unavailable();
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size>16*1024*1024 || (stat.mode & 0o022) !== 0 ||
      createHash('sha256').update(await readFile(file)).digest('hex')!==digest) throw unavailable();
}

// Executables are supplied only by the trusted host installation. No job text,
// credentials, shell, output files, model downloads or document paths.
function pipe(file:string, args:string[], input:Buffer, signal:AbortSignal) {
  return new Promise<unknown>((resolve,reject) => {
    const child = execFile(file,args,{
      encoding:'utf8',killSignal:'SIGKILL',maxBuffer:512*1024,timeout:20_000,
      env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',PHARMACY_OCR_WORKER_PID:String(process.pid)},
    }, (error,stdout) => {
      if (!error && !signal.aborted) {
        try { resolve(JSON.parse(stdout)); return; } catch { /* invalid private output */ }
      }
      reject(unavailable());
    });
    // Abort via kill, then wait for execFile's close callback before releasing
    // the slot. Passing signal directly can reject while the child is alive.
    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort',abort,{once:true});
    child.once('close',()=>signal.removeEventListener('abort',abort));
    if (signal.aborted) abort();
    child.stdin?.on('error',()=>{ /* EPIPE after cancellation or early engine exit */ });
    child.stdin?.end(input);
  });
}

export async function loadVisionEngine(): Promise<LocalOcr> {
  const binary = process.env.PHARMACY_OCR_ENGINE;
  const binarySha256 = process.env.PHARMACY_OCR_ENGINE_SHA256;
  if (process.platform!=='darwin' || !binary || !binarySha256) throw unavailable();
  const check = () => Promise.all([verifiedFile(binary,binarySha256),verifiedFile(parser,parserSha256)]);
  await check();
  return {
    binarySha256,
    async recognize(bytes,source,signal) {
      await check();
      signal.throwIfAborted();
      const {draftId,assetId,revision,sha256} = source;
      if (createHash('sha256').update(bytes).digest('hex')!==sha256) throw unavailable();
      const binding = {schema:'receipt-original-binding/v1',draftId,assetId,revision,sha256};
      const vision = await pipe(binary,[],bytes,signal);
      signal.throwIfAborted();
      const result = await pipe('/usr/bin/python3',['-I','-B',parser,'--proposal-stdin'],
        Buffer.from(JSON.stringify({binding,vision})),signal);
      return readReview(result,source);
    },
  };
}
