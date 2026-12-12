// The same app receives the original TLSSocket. Never infer client identity from headers.
import {createServer} from 'node:https';
import {isIPv4} from 'node:net';
import {networkInterfaces} from 'node:os';
import {X509Certificate,createPrivateKey,randomUUID} from 'node:crypto';
import {constants,openSync,closeSync,fstatSync,readFileSync,realpathSync} from 'node:fs';

const fail = (condition, code) => { if (!condition) throw Error(code); };
const ipnum = ip => ip.split('.').reduce((a,b)=>((a<<8)+Number(b))>>>0,0);
const privateIp = ip => isIPv4(ip) && (/^10\./.test(ip)||/^192\.168\./.test(ip)||/^172\.(?:1[6-9]|2[0-9]|3[01])\./.test(ip));
export function validateProfile(p, interfaces=networkInterfaces()) {
  fail(p && privateIp(p.bind) && Number.isInteger(p.port) && p.port>=1024 && p.port<=65535,'PRIVATE_BIND_REQUIRED');
  const match=Object.entries(interfaces).flatMap(([name,rows])=>/^en\d+$/.test(name)?rows:[])
    .filter(x=>x.family==='IPv4' && !x.internal && x.address===p.bind);
  fail(match.length===1 && isIPv4(match[0].netmask),'INTERFACE_CHANGED');
  const mask=ipnum(match[0].netmask), net=(ipnum(p.bind)&mask)>>>0, broadcast=(net|~mask)>>>0;
  fail(mask!==0 && net!==ipnum(p.bind) && broadcast!==ipnum(p.bind),'PRIVATE_BIND_REQUIRED');
  fail(Array.isArray(p.peers) && p.peers.length>0 && p.peers.length<=8 && new Set(p.peers).size===p.peers.length &&
    p.peers.every(ip=> privateIp(ip) && ((ipnum(ip)&mask)>>>0)===net && ipnum(ip)!==net && ipnum(ip)!==broadcast),'INVALID_PEER_LIST');
  fail(typeof p.name==='string' && (p.name===p.bind || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(p.name)),'INVALID_LAN_NAME');
  return {origin:'https://'+p.name+(p.port===443?'':':'+p.port),peers:new Set(p.peers)};
}
function pem(path,key) {
  fail(typeof path==='string' && path.startsWith('/') && path.length<=1024 && realpathSync(path)===path,'UNSAFE_PEM');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=fstatSync(fd);fail(s.isFile() && s.nlink===1 && s.size>0 && s.size<=65536 &&
      (!key || s.uid===process.getuid()) && !(s.mode & (key?0o077:0o022)),'UNSAFE_PEM');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
export function validateCertificate(p, chain, key, now=Date.now()) {
  const leaf=new X509Certificate(chain);
  fail(!leaf.ca && Date.parse(leaf.validFrom)<=now && Date.parse(leaf.validTo)>now &&
    (!leaf.keyUsage || leaf.keyUsage.includes('1.3.6.1.5.5.7.3.1')),'INVALID_LEAF');
  fail(isIPv4(p.name)?leaf.checkIP(p.name):leaf.checkHost(p.name,{subject:'never',wildcards:false}),'CERT_NAME_MISMATCH');
  fail(leaf.checkPrivateKey(createPrivateKey(key)),'CERT_KEY_MISMATCH');return leaf;
}
const ambiguous=k=>/^(forwarded|x-real-ip|x-client-ip|true-client-ip|cf-connecting-ip|x-original-url|x-rewrite-url|x-forwarded(?:-.+)?)$/i.test(k);
export function admission(req,p,owned){
  if (!req.socket.encrypted || req.socket.localAddress!==p.bind || !owned.peers.has(req.socket.remoteAddress)) return 403;
  if(req.socket.servername && req.socket.servername.toLowerCase()!==p.name) return 421;
  if(!isIPv4(p.name) && !req.socket.servername) return 421;
  const h=req.headers, d=req.headersDistinct;
  if(d.host?.length!==1 || h.host!==new URL(owned.origin).host) return 421;
  if(Object.keys(h).some(ambiguous) || !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(req.method) ||
    !req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return 400;
  if(h['sec-fetch-site']==='cross-site' || (d.origin && (d.origin.length!==1 || h.origin!==owned.origin)) ||
     (!['GET','HEAD'].includes(req.method) && h.origin!==owned.origin)) return 403;
  return 0;
}
// This is same-origin only. Do not advertise the loopback CORS policy on the independent TLS listener.
export function sameOriginResponse(res) {
  // Express swaps the response prototype per application. A subclass override is lost.
  const set=res.setHeader;
  Object.defineProperty(res,'setHeader',{value:function(name,value) {
    return /^access-control-/i.test(name)?this:set.call(this,name,value);
  }});
}
// An omitted deadline preserves the original two-hour CLI grant. An explicit deadline
// is never silently shortened: the host operator must know which shift is covered.
export function entryDeadline(requested, certificateUntil, now) {
  if (requested === undefined) return Math.min(now + 2 * 3600_000, certificateUntil);
  fail(typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(requested),'INVALID_LAN_DEADLINE');
  const until = Date.parse(requested);
  const canonical = requested.includes('.') ? requested : requested.replace('Z','.000Z');
  fail(Number.isFinite(until) && new Date(until).toISOString() === canonical &&
    until > now && until <= now + 24 * 3600_000,'INVALID_LAN_DEADLINE');
  fail(until <= certificateUntil,'CERT_EXPIRES_BEFORE_ENTRY');
  return until;
}
export function privateIngress(app, inspectProfile=validateProfile) {
  let current=null,draining=null;
  async function disable() {
    if(draining)await draining;
    const s=current;
    if(s) {
      current=null;clearInterval(s.timer);clearTimeout(s.deadlineTimer);
      const stopped=new Promise(resolve=>s.server.close(resolve));
      for(const socket of s.sockets) socket.destroy();
      s.server.closeAllConnections();draining=stopped;try {await stopped;}finally {draining=null;}
    }
    return {status:'LAN_OFF'};
  }
  function remaining(s) {
    return Math.min(s.until - Date.now(), s.monotonicUntil - performance.now());
  }
  function armDeadline(s, until, now) {
    clearTimeout(s.deadlineTimer);
    s.until = until;
    s.monotonicUntil = performance.now() + until - now;
    s.revision = randomUUID();
    s.deadlineTimer = setTimeout(() => { if (current === s) void disable(); }, Math.max(0, Math.ceil(remaining(s))));
    s.deadlineTimer.unref();
  }
  const valid=s=>{
    try {inspectProfile(s.profile);return remaining(s)>0;} catch{return false;}
  };
  function info(){return current?{status:'LAN_ON',origin:current.owned.origin,
    until:new Date(current.until).toISOString(),remainingSeconds:Math.max(0,Math.ceil(remaining(current)/1000)),
    certificateUntil:new Date(current.certificateUntil).toISOString(),revision:current.revision,
    fingerprint:current.fingerprint}:{status:'LAN_OFF'};}
  return async function control(cmd,p) {
    if(draining)await draining;
    if(cmd==='lan-disable') return disable();
    if(current && !valid(current)) await disable();
    if(cmd==='lan-status') return info();
    if(cmd==='lan-renew'){
      fail(current,'LAN_INACTIVE');
      fail(p?.revision===current.revision,'LAN_GRANT_CHANGED');
      const now=Date.now();
      fail(p.until !== undefined,'INVALID_LAN_DEADLINE');
      const until=entryDeadline(p.until,current.certificateUntil,now);
      fail(until>current.until,'RENEW_MUST_EXTEND');
      armDeadline(current,until,now);
      return info();
    }
    fail(cmd==='lan-enable' && !current,'LAN_ALREADY_ENABLED');
    const owned=inspectProfile(p),cert=pem(p.cert,false),key=pem(p.key,true);
    const sockets=new Set();
    let leaf,certificateUntil,until;
    let server;
    try {
      const now=Date.now();
      leaf=validateCertificate(p,cert,key,now);
      certificateUntil=Date.parse(leaf.validTo);
      until=entryDeadline(p.until,certificateUntil,now);
      server=createServer({cert,key,minVersion:'TLSv1.2',handshakeTimeout:5000,headersTimeout:10000,requestTimeout:30000,maxHeaderSize:16384},(req,res)=>{
        const s=current;
        if(!s || s.server!==server || !valid(s)) {res.destroy();if(s?.server===server)void disable();return;}
        const code=admission(req,p,owned);
        if(code){res.writeHead(code,{'Cache-Control':'no-store',Connection:'close'}).end();return;}
        if(req.url.startsWith('/api/'))res.setHeader('Cache-Control','no-store');
        sameOriginResponse(res);app(req,res);
      });
      server.maxConnections=64;server.keepAliveTimeout=5000;
      server.prependListener('connection',sock=>{
        sockets.add(sock);sock.once('close',()=>sockets.delete(sock));
        if(!owned.peers.has(sock.remoteAddress))sock.destroy();
      });
      server.on('upgrade',(_r,sock)=>sock.destroy());server.on('connect',(_r,sock)=>sock.destroy());
      await new Promise((resolve,reject)=>{server.once('error',reject);server.listen({host:p.bind,port:p.port,exclusive:true},()=>{server.off('error',reject);resolve();});});
    } finally {key.fill(0);}
    const s={profile:p,owned,server,sockets,certificateUntil,fingerprint:leaf.fingerprint256};current=s;
    armDeadline(s,until,Date.now());
    if (!valid(s)) {await disable();throw Error('INVALID_LAN_DEADLINE');}
    server.on('error',()=>{if(current===s)void disable();});
    s.timer=setInterval(()=>{if(current===s && !valid(s))void disable();},5000);s.timer.unref();
    return info();
  };
}
