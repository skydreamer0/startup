import {describe,it,expect} from 'vitest';
import type {IncomingMessage} from 'node:http';
import {crc32,deflateSync} from 'node:zlib';
import {originalHeaders,validateOriginalPng,UploadSlots} from './original-upload-input';
function image(raw:Buffer, extra=false){
  function chunk(t:string,b:Buffer){const v=Buffer.alloc(12+b.length);v.writeUInt32BE(b.length);v.write(t,4);b.copy(v,8);v.writeUInt32BE(crc32(v.subarray(4,-4)),v.length-4);return v;}
  const h=Buffer.alloc(13);h.writeUInt32BE(1);h.writeUInt32BE(1,4);h[8]=8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),
    chunk('IDAT',Buffer.concat([deflateSync(raw),Buffer.alloc(extra?1:0)])),chunk('IEND',Buffer.alloc(0))]);
}
describe('receipt PNG intake',()=>{
  it('bounds decoded pixels, scanline filters, trailing compressed and trailing container bytes',async()=>{
    await expect(validateOriginalPng(image(Buffer.from([1,0])))).resolves.toBeUndefined();
    for (const bad of [image(Buffer.from([5,0])),image(Buffer.alloc(0)),image(Buffer.alloc(8192)),image(Buffer.alloc(2),true),Buffer.concat([image(Buffer.alloc(2)),Buffer.from('junk')])])
      await expect(validateOriginalPng(bad)).rejects.toMatchObject({statusCode:422});
  });
  it('rejects absent or contradictory length and encoded/non-PNG data',()=>{
    const h={'content-type':'image/png','content-length':'12','x-original-sha256':'a'.repeat(64)};
    for(const extra of [{'content-type':'application/json'},{'content-encoding':'gzip'},{'content-length':'10000000'},{'content-length':''},{'transfer-encoding':'chunked'}])
      expect(()=>originalHeaders({headers:{...h,...extra}} as IncomingMessage)).toThrow();
  });
  it('release is idempotent',()=>{const s=new UploadSlots(),a=s.enter(),b=s.enter();expect(()=>s.enter()).toThrow();a();a();const c=s.enter();expect(()=>s.enter()).toThrow();b();c();});
});
