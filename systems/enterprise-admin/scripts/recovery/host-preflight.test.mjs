import test from 'node:test';import assert from 'node:assert/strict';
import {preflight} from './host-preflight.mjs';
const socket='/synthetic/docker.sock', stat=async()=>({isSocket:()=>true});
test('read-only preflight uses selected local socket and refuses unsupported versions',async()=>{
  for(const [v,expected] of [['2.24.3','COMPOSE_TOO_OLD'],['2.24.4','ENGINE_READY'],['v2.30.9','ENGINE_READY'],['2.24.4-rc1','COMPOSE_UNVERIFIED'],['oops','COMPOSE_UNVERIFIED']]){
    const calls=[],run=args=>{calls.push(args);return args[2]==='compose'?v:'1';};
    assert.equal(await preflight(socket,{stat,run}),expected);
    assert.deepEqual(calls,[['--version'],['--host','unix://'+socket,'version','--format','{{.Server.Version}}'],['--host','unix://'+socket,'compose','version','--short']]);
  }
});
test('missing CLI, invalid socket, unreachable engine, missing compose remain distinct',async()=>{
  const err=Object.assign(Error('never disclose raw output'),{code:'ENOENT'});
  assert.equal(await preflight('tcp://not-local',{stat,run:()=>assert.fail()}),'INVALID_SOCKET');
  assert.equal(await preflight(socket,{stat,run:()=>{throw err;}}),'NO_CLI');
  assert.equal(await preflight(socket,{stat:async()=>{throw err;},run:()=>1}),'SOCKET_UNAVAILABLE');
  assert.equal(await preflight(socket,{stat:async()=>({isSocket:()=>false}),run:()=>1}),'INVALID_SOCKET');
  assert.equal(await preflight(socket,{stat,run:a=>{if(a[2]==='version')throw err;return 'ok';}}),'ENGINE_UNAVAILABLE');
  assert.equal(await preflight(socket,{stat,run:a=>{if(a[2]==='compose')throw err;return 'ok';}}),'NO_COMPOSE');
});
