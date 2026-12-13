// The native host reuses the packaged HTTP API, DB role and web assets.
// It never uses backend/server.ts's unrestricted listen() or publishes PostgreSQL.
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {writeSync,closeSync} from 'node:fs';
import {Socket} from 'node:net';
import {resolve,join} from 'node:path';
import {once} from 'node:events';
import {privateIngress} from './native-private-https.mjs';
const root=resolve(process.cwd(),'..'), req=createRequire(join(root,'backend/package.json'));
const express=req('express'), pg=req('./dist/lib/prisma.js').basePrisma;
const hold=await req('./dist/platform/recovery/runtime-hold.js').prepareRecoveryRuntime(pg);
await req('./dist/platform/access/runtime-role.js').assertRuntimeRole(pg);
const api=req('./dist/app.js').createApp(hold), web=express();
const origin=new URL(process.env.URL);
if(origin.hostname!=='127.0.0.1'||origin.protocol!=='http:'||!origin.port)throw Error('LOCAL_ORIGIN_REQUIRED');
web.use((rq,rs,next)=>{
  rs.set('Referrer-Policy','no-referrer');next();});
web.use((rq,rs,next)=>/^\/(?:api(?:\/|$)|ready$|health$)/.test(rq.path)?api(rq,rs):next());
for(const [base,app] of [['/pos','pos-ui'],['/','admin-ui']]){
 const dir=join(root,app,'dist');
 const html=(await readFile(join(dir,'index.html'),'utf8')).replace(/<link\b[^>]*\bhref="https:\/\/fonts\.(?:googleapis|gstatic)\.com[^"]*"[^>]*>/g,'');
 // Only Admin can talk to the existing terminal-local medicine label helper.
 // The helper still checks its origin and bearer token; POS keeps self only.
 const connect=app==='admin-ui' ? "connect-src 'self' http://127.0.0.1:8765" : "connect-src 'self'";
 web.use(base,(rq,rs,next)=>{rs.set('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; "+connect+"; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; worker-src 'self' blob:; media-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");next();});
 web.get(base==='/'?'/index.html':base+'/index.html',(_,rs)=>rs.type('html').send(html));
 web.use(base,express.static(dir,{index:false,dotfiles:'deny',redirect:false}));
 web.get(base==='/'?/^(?!\/api(?:\/|$)).*/:/^\/pos(?:\/.*)?$/,(_,rs)=>rs.type('html').send(html));
}
// Physical TLS and loopback call this same Express instance; the external gate validates
// its own authority/origin, never rewrites remoteAddress, and never enables 'trust proxy'.
const lan=privateIngress(web);
if(process.env.PH_NATIVE_LAN_FD) {
 const fd=Number(process.env.PH_NATIVE_LAN_FD);
 if(!Number.isInteger(fd)||fd<3)throw Error('INVALID_LAN_FD');
 const channel=new Socket({fd,readable:true,writable:true});let input='',pending=Promise.resolve(),dead=false;
 const lost=()=>{dead=true;pending=pending.then(()=>lan('lan-disable'));};channel.once('close',lost);channel.on('error',()=>channel.destroy());
 channel.setEncoding('utf8');channel.on('data',chunk=>{
   input+=chunk;
   if(Buffer.byteLength(input)>8192){channel.destroy();return;}
   let index;
   while((index=input.indexOf('\n'))!==-1){
     const line=input.slice(0,index);input=input.slice(index+1);
     pending=pending.then(async()=>{
       if(dead)return;
       let out;
       try{const {cmd,profile}=JSON.parse(line);out=await lan(cmd,profile);}
       catch(e){out={status:'REFUSED',code:/^[A-Z][A-Z_]{2,42}$/.test(e.message)?e.message:'LAN_CONFIG_OR_BIND'};}
       if(!dead)channel.write(JSON.stringify(out)+'\n');
     });
   }
 });
}
const server=createServer((rq,rs)=>{if(rq.headers.host!==origin.host){rs.writeHead(421).end();return;}web(rq,rs);});server.listen(Number(origin.port),'127.0.0.1');await once(server,'listening');
if(process.env.PH_NATIVE_BOUND_FD){
 const fd=Number(process.env.PH_NATIVE_BOUND_FD);if(!Number.isInteger(fd)||fd<3)throw Error('INVALID_BIND_FD');
 writeSync(fd,'NATIVE_BOUND '+process.pid+' '+server.address().port+'\n');closeSync(fd);
}
const close=async()=>{await lan('lan-disable');server.close();server.closeAllConnections();await pg.$disconnect();process.exit(0);};
if(process.env.PH_NATIVE_OWNER_FD){
 const fd=Number(process.env.PH_NATIVE_OWNER_FD);if(!Number.isInteger(fd)||fd<3)throw Error('INVALID_OWNER_FD');
 // An fs stream keeps a blocking worker read alive when a standalone TERM arrives.
 const owner=new Socket({fd,readable:true,writable:false});owner.once('error',close);owner.once('end',close);owner.resume();
}
process.once('SIGTERM',close);process.once('SIGINT',close);
