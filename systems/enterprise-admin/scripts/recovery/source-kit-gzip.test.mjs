import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {sourceKitGzip} from './source-kit-gzip.mjs';

async function encode(chunks) {
  const out=[];
  for await (const part of sourceKitGzip(chunks)) out.push(part);
  return Buffer.concat(out);
}

test('canonical empty gzip has a platform-neutral header and fixed bytes',async()=>{
  const bytes=await encode([]);
  assert.equal(bytes.toString('hex'),'1f8b08000000000000ff010000ffff0000000000000000');
  assert.equal(gunzipSync(bytes).length,0);
});

test('headers and archive bytes do not change with upstream chunk boundaries',async()=>{
  const fixture=Buffer.alloc(131070);
  for(let i=0;i<fixture.length;i++)fixture[i]=i%251;
  const contiguous=await encode([fixture]);
  const split=await encode([fixture.subarray(0,4),fixture.subarray(4,65535),
    fixture.subarray(65535,77777),fixture.subarray(77777)]);
  assert.deepEqual(contiguous,split);
  assert.deepEqual(gunzipSync(split),fixture);
  assert.equal(split[9],255);
  const digest=createHash('sha256').update(contiguous).digest('hex');
  assert.equal(digest,'eca20ad52cdd8b36484c3878b978b059846b98f3bf54e970c9cdf8867d7db1c5');
});
