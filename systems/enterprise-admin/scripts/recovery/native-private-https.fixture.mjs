// Fork-free, loopback-only transport fixture. No OS trust, interface or browser settings are changed.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {chmod,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:net';
import {request as tlsRequest} from 'node:https';
import {X509Certificate} from 'node:crypto';

export async function withTlsExpiry({recovery,app},run) {
  const {privateIngress} = await import(pathToFileURL(join(recovery,'native-private-https.mjs')));
  const dir=await realpath(await mkdtemp(join(tmpdir(),'pharmacy-entry-')));
  let control;
  try {
    const config=join(dir,'openssl.cnf'),ca=join(dir,'root.pem'),cert=join(dir,'leaf.pem'),key=join(dir,'leaf.key');
    await writeFile(config,'[req]\ndistinguished_name=dn\n[dn]\n[root]\nbasicConstraints=critical,CA:true\nkeyUsage=critical,keyCertSign\n[leaf]\nbasicConstraints=critical,CA:false\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n');
    const openssl=(...args)=>execFileSync('openssl',args,{cwd:dir,stdio:'ignore'});
    openssl('req','-x509','-newkey','rsa:2048','-nodes','-subj','/CN=Synthetic Root','-config',config,'-extensions','root','-days','2','-keyout','root.key','-out',ca);
    openssl('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=Synthetic Loopback','-keyout',key,'-out','leaf.csr');
    openssl('x509','-req','-in','leaf.csr','-CA',ca,'-CAkey','root.key','-CAcreateserial','-days','1','-extfile',config,'-extensions','leaf','-out',cert);
    await chmod(key,0o600);await chmod(cert,0o600);
    const bind='127.0.0.1',probe=createServer();probe.listen(0,bind);await once(probe,'listening');
    const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
    const origin='https://'+bind+':'+port,peers=[bind],profile={name:bind,bind,peers,port,key,cert};
    const certEnd=Date.parse(new X509Certificate(await readFile(cert)).validTo);
    const trust=await readFile(ca);
    let hold=false,outboundHeld=false;
    control=privateIngress((req,res)=>{
      if(hold){
        hold=false;assert.equal(req.method,'POST');
        res.end=function(){outboundHeld=true;return this;};
      }
      app(req,res);
    },p=>{
      // Physical interface enumeration is the single substituted dependency. All sockets,
      // admission checks, certificates, absolute expiry, drain and persistence paths run normally.
      assert.equal(p.bind,bind);assert.equal(p.name,bind);assert.equal(p.port,port);assert.deepEqual(p.peers,peers);
      return {origin,peers:new Set(peers)};
    });
    const enable=(ms=60_000)=>control('lan-enable',{...profile,until:new Date(Date.now()+ms).toISOString()});
    const status=()=>control('lan-status');
    const dropNextResponseAtExpiry=async()=>{
      await control('lan-disable');hold=true;outboundHeld=false;await enable(2500);
    };
    const request=(method,path,token,body,reservationId)=>new Promise((resolve,reject)=>{
      assert.ok(path.startsWith('/') && !path.startsWith('//'));
      const req=tlsRequest(origin+path,{method,agent:false,ca:trust,timeout:10_000,headers:{Origin:origin,
        ...(token?{Authorization:'Bearer '+token}:{}),...(reservationId?{'X-Checkout-Reservation':reservationId}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})}},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.once('error',reject);
        res.once('end',()=>{try {
          const text=Buffer.concat(chunks).toString('utf8');
          resolve({status:res.statusCode,body:text?JSON.parse(text):null});
        }catch(e){reject(e);}});
      });
      req.once('error',reject);req.once('timeout',()=>req.destroy(Error('TLS_FIXTURE_TIMEOUT')));
      req.end(body===undefined?undefined:JSON.stringify(body));
    });
    const initial=await enable();
    return await run({initial,status,enable,request,dropNextResponseAtExpiry,wasResponseHeld:()=>outboundHeld,
      renew:(revision,until)=>control('lan-renew',{revision,until}),close:()=>control('lan-disable'),certEnd});
  } finally {if(control) await control('lan-disable');await rm(dir,{recursive:true,force:true});}
}
