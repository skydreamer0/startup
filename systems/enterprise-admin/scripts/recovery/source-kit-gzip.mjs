// RFC 1952 gzip containing deterministic RFC 1951 stored blocks.
// No platform gzip OS byte, compressor version, CPU-specific encoder or
// upstream stream chunking can change the resulting bytes.
import {crc32} from 'node:zlib';
const BLOCK=65535;

export async function* sourceKitGzip(source) {
  // Gzip header: deflate, no fields, mtime zero, no extra flags, OS unknown.
  yield Buffer.from([0x1f,0x8b,8,0,0,0,0,0,0,255]);
  let chunk=Buffer.allocUnsafe(BLOCK+5), used=0, checksum=0, size=0;
  const header=(last,n)=>{
    chunk[0]=Number(last); // BFINAL, then BTYPE=00 and zero alignment bits.
    chunk.writeUInt16LE(n,1);chunk.writeUInt16LE(n^0xffff,3);
  };
  for await(const input of source){
    const bytes=Buffer.from(input);
    checksum=crc32(bytes,checksum);
    size=(size+bytes.length)>>>0;
    for(let offset=0; offset<bytes.length;){
      const n=Math.min(BLOCK-used,bytes.length-offset);
      bytes.copy(chunk,5+used,offset,offset+n);
      used+=n;offset+=n;
      if(used===BLOCK){
        header(false,used);yield chunk;
        chunk=Buffer.allocUnsafe(BLOCK+5);used=0;
      }
    }
  }
  header(true,used);yield chunk.subarray(0,used+5);
  const tail=Buffer.alloc(8);
  tail.writeUInt32LE(checksum,0);tail.writeUInt32LE(size,4);
  yield tail;
}
