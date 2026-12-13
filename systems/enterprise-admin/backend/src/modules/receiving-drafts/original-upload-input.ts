// PNG only: non-interlaced 8-bit gray/RGB with optional alpha. Keep original
// bytes; never display, execute or expand arbitrary client content on the POS.
import type { IncomingMessage } from 'node:http';
import { crc32, createInflate } from 'node:zlib';
import { Readable } from 'node:stream';
import { AppError } from '../../lib/errors';
import { maxOriginalBytes, originalRequestHeaders } from '../../kernel/v1/receiving.generated';
export { maxOriginalBytes };
const invalid=()=>new AppError(422,'Unsupported or damaged PNG','ORIGINAL_INVALID');
export const uploadPath='/api/v1/admin/receiving-drafts/:id/history/:revision/originals/:assetId';
export function originalHeaders(req:Pick<IncomingMessage,'headers'>){
  if (req.headers['content-type']!=='image/png'||req.headers['content-encoding']!==undefined)
    throw new AppError(415,'PNG originals only','ORIGINAL_TYPE_UNSUPPORTED');
  const size=req.headers['content-length'], sha256=req.headers['x-original-sha256'];
  if(typeof size!=='string'||!/^[1-9][0-9]{0,8}$/.test(size)||req.headers['transfer-encoding']!==undefined)
    throw new AppError(411,'Exact original length required','ORIGINAL_LENGTH_REQUIRED');
  if(Number(size)>maxOriginalBytes) throw new AppError(413,'Original too large','ORIGINAL_TOO_LARGE');
  if(typeof sha256!=='string'||!originalRequestHeaders.safeParse(req.headers).success)
    throw new AppError(400,'Original SHA-256 required','ORIGINAL_SHA_REQUIRED');
  return {sha256,byteLength:Number(size),mediaType:'image/png' as const};
}
export class UploadSlots {
  private used=0;
  enter(){
    // Always reserve for a maximum-size body; do not trust Content-Length to
    // predict memory. Store.put copies once and can read a third copy on replay.
    if(this.used>=2) throw new AppError(503,'Original upload busy','ORIGINAL_UPLOAD_BUSY');
    this.used++;
    let held=true;
    return ()=>{if(held){held=false;this.used--;}};
  }
}
export function readOriginalBody(req:IncomingMessage, size:number, timeoutMs=20_000):Promise<Buffer>{
  if(req.destroyed||req.aborted) return Promise.reject(invalid());
  const bytes=Buffer.allocUnsafe(size);
  return new Promise((resolve,reject)=>{
    let n=0;
    const clear=()=>{clearTimeout(timer);req.off('data',chunk);req.off('end',end);req.off('aborted',fail);req.off('error',fail);req.off('close',close);};
    const fail=()=>{clear();req.pause();reject(invalid());};
    const close=()=>{if(!req.complete) fail();};
    const end=()=>{clear();if(n!==size) reject(invalid());else resolve(bytes);};
    const chunk=(data:Buffer)=>{if(!Buffer.isBuffer(data)||n+data.length>size){fail();return;}data.copy(bytes,n);n+=data.length;};
    const timer=setTimeout(()=>{fail();req.destroy();},timeoutMs);
    req.once('end',end).once('aborted',fail).once('error',fail).once('close',close).on('data',chunk);
  });
}
export async function validateOriginalPng(bytes:Buffer){
  if(bytes.length<57||!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw invalid();
  let p=8,row=0,height=0,blocks=0,comp=0,end=false;
  const ids:Buffer[]=[], seen=new Set<string>();
  while(p+12<=bytes.length&&!end){
    const n=bytes.readUInt32BE(p), type=bytes.toString('latin1',p+4,p+8);
    if(++blocks>512||n>bytes.length-p-12) throw invalid();
    const data=bytes.subarray(p+8,p+8+n);
    if(crc32(bytes.subarray(p+4,p+8+n))!==bytes.readUInt32BE(p+8+n)) throw invalid();
    if(blocks===1){
      if(type!=='IHDR'||n!==13) throw invalid();
      const w=data.readUInt32BE(0);height=data.readUInt32BE(4);
      const channels=({0:1,2:3,4:2,6:4} as Record<number,number>)[data[9]];
      if(!w||!height||w>8192||height>8192||w*height>8_000_000||!channels||data[8]!==8||data[10]||data[11]||data[12]) throw invalid();
      row=w*channels+1;
    } else if(type==='IDAT'){ids.push(data);comp+=n;}
    else if(type==='IEND'){if(!ids.length||n!==0) throw invalid();end=true;}
    else {
      // Strict profile: no arbitrary text, embedded files, APNG, palette, or
      // unknown chunks. Common fixed length colour/physical metadata only.
      const lengths:Record<string,number>={sRGB:1,pHYs:9,gAMA:4,cHRM:32};
      if(ids.length||seen.has(type)||!Object.prototype.hasOwnProperty.call(lengths,type)||n!==lengths[type]) throw invalid();
      if((type==='sRGB'&&data[0]>3)||(type==='pHYs'&&data[8]>1)||(type==='gAMA'&&data.readUInt32BE()===0)) throw invalid();
      seen.add(type);
    }
    p+=12+n;
  }
  if(!end||p!==bytes.length||!comp) throw invalid();
  const stream=createInflate({chunkSize:32*1024}), source=Readable.from(ids);
  let count=0,next=0;
  try {
    source.pipe(stream);
    for await (const part of stream){
      const b=part as Buffer;
      if(count+b.length>height*row) throw invalid();
      while(next<count+b.length){if(b[next-count]>4) throw invalid();next+=row;}
      count+=b.length;
    }
    if(count!==height*row||stream.bytesWritten!==comp) throw invalid();
  } catch {throw invalid();}
  finally {source.destroy();stream.destroy();}
}
