// The native host reuses the packaged HTTP API, DB role and web assets.
// It never uses backend/server.ts's unrestricted listen() or publishes PostgreSQL.
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {writeSync,closeSync} from 'node:fs';
import {Socket} from 'node:net';
import {resolve,join} from 'node:path';
import {once} from 'node:events';
const root=resolve(process.cwd(),'..'), req=createRequire(join(root,'backend/package.json'));
const express=req('express'), pg=req('./dist/lib/prisma.js').basePrisma;
const hold=await req('./dist/platform/recovery/runtime-hold.js').prepareRecoveryRuntime(pg);
await req('./dist/platform/access/runtime-role.js').assertRuntimeRole(pg);
const api=req('./dist/app.js').createApp(hold), web=express();
const origin=new URL(process.env.URL);
if(origin.hostname!=='127.0.0.1'||origin.protocol!=='http:'||!origin.port)throw Error('LOCAL_ORIGIN_REQUIRED');
web.use((rq,rs,next)=>{if(rq.headers.host!==origin.host)return rs.sendStatus(421);
  rs.set('Referrer-Policy','no-referrer');next();});
web.use((rq,rs,next)=>/^\/(?:api(?:\/|$)|ready$|health$)/.test(rq.path)?api(rq,rs):next());
for(const [base,app] of [['/pos','pos-ui'],['/','admin-ui']]){
 const dir=join(root,app,'dist');
 const html=(await readFile(join(dir,'index.html'),'utf8')).replace(/<link\b[^>]*\bhref="https:\/\/fonts\.(?:googleapis|gstatic)\.com[^"]*"[^>]*>/g,'');
 web.use(base,(rq,rs,next)=>{rs.set('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; worker-src 'self' blob:; media-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");next();});
 web.get(base==='/'?'/index.html':base+'/index.html',(_,rs)=>rs.type('html').send(html));
 web.use(base,express.static(dir,{index:false,dotfiles:'deny',redirect:false}));
 web.get(base==='/'?/^(?!\/api(?:\/|$)).*/:/^\/pos(?:\/.*)?$/,(_,rs)=>rs.type('html').send(html));
}
const server=createServer(web);server.listen(Number(origin.port),'127.0.0.1');await once(server,'listening');
if(process.env.PH_NATIVE_BOUND_FD){
 const fd=Number(process.env.PH_NATIVE_BOUND_FD);if(!Number.isInteger(fd)||fd<3)throw Error('INVALID_BIND_FD');
 writeSync(fd,'NATIVE_BOUND '+process.pid+' '+server.address().port+'\n');closeSync(fd);
}
const close=async()=>{server.close();server.closeAllConnections();await pg.$disconnect();process.exit(0);};
if(process.env.PH_NATIVE_OWNER_FD){
 const fd=Number(process.env.PH_NATIVE_OWNER_FD);if(!Number.isInteger(fd)||fd<3)throw Error('INVALID_OWNER_FD');
 // An fs stream keeps a blocking worker read alive when a standalone TERM arrives.
 const owner=new Socket({fd,readable:true,writable:false});owner.once('error',close);owner.once('end',close);owner.resume();
}
process.once('SIGTERM',close);process.once('SIGINT',close);
