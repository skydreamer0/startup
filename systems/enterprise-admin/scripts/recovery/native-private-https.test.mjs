import test from 'node:test';
import assert from 'node:assert/strict';
import {validateProfile,admission,privateIngress,sameOriginResponse} from './native-private-https.mjs';
const p={bind:'192.168.40.10',port:8443,name:'pharmacy.local',peers:['192.168.40.11','192.168.40.12']};
const n={en0:[{family:'IPv4',address:p.bind,netmask:'255.255.255.0',internal:false}]}, scope=validateProfile(p,n);
const request=(o={})=>({socket:{encrypted:true,localAddress:p.bind,remoteAddress:p.peers[0],servername:p.name},headers:{host:'pharmacy.local:8443',origin:scope.origin},headersDistinct:{host:['pharmacy.local:8443'],origin:[scope.origin]},method:'POST',url:'/api/v1/admin/auth/login',...o});
test('only assigned physical private IPv4 plus finite individual on-link peers',()=>{
  for(const bind of ['0.0.0.0','8.8.8.8','127.0.0.1','::','192.168.40.99'])assert.throws(()=>validateProfile({...p,bind},n));
  for(const peers of [[],['192.168.40.0'],['192.168.40.255'],['192.168.41.1'],[p.peers[0],p.peers[0]]])assert.throws(()=>validateProfile({...p,peers},n));
  assert.throws(()=>validateProfile(p,{utun0:n.en0}));assert.equal(scope.origin,'https://pharmacy.local:8443');
});
test('bound TLS peer, SNI, single authority and independent browser origin',()=>{
  const r=request();assert.equal(admission(r,p,scope),0);
  for(const socket of [{encrypted:false},{localAddress:'127.0.0.1'},{servername:false},{servername:'other.local'},{remoteAddress:'192.168.40.44'}])
    assert.notEqual(admission(request({socket:{...r.socket,...socket}}),p,scope),0);
  for(const delta of [{host:'127.0.0.1:18770'},{origin:'http://127.0.0.1:18770'},{origin:undefined},{'x-forwarded-for':p.peers[1]}])
    assert.notEqual(admission(request({headers:{...r.headers,...delta}}),p,scope),0);
  assert.equal(admission(request({method:'GET',headers:{host:r.headers.host},headersDistinct:{host:[r.headers.host]}}),p,scope),0);
  assert.equal(admission(request({headersDistinct:{host:[r.headers.host,r.headers.host]}}),p,scope),421);
});
test('inactive by default; disabling an inactive entry never starts the loopback host',async()=>{
  const ctrl=privateIngress(()=>assert.fail());assert.deepEqual(await ctrl('lan-status'),{status:'LAN_OFF'});
  assert.deepEqual(await ctrl('lan-disable'),{status:'LAN_OFF'});
});

test('the TLS-only CORS policy survives Express reparenting; other headers stay intact',()=>{
  const received={}, expressResponse={setHeader(n,v){received[n]=v;return this;}};
  const res=Object.create(expressResponse);
  sameOriginResponse(res);Object.setPrototypeOf(res,{...expressResponse});
  res.setHeader('Access-Control-Allow-Origin','http://127.0.0.1:18770');
  res.setHeader('Content-Type','application/json');
  assert.deepEqual(received,{'Content-Type':'application/json'});
});
