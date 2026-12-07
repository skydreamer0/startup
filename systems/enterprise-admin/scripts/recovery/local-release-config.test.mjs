import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {credentialsEnv,composeArgs,verifyPlan,checkKeys} from './local-release.mjs';

const keys=Object.fromEntries(['PH_OWNER','PH_RUNTIME','PH_ACCESS','PH_REFRESH'].map(k=>[k,randomBytes(32).toString('hex')]));
test('secrets must be four distinct high-entropy-format values; no examples',()=>{
  assert.doesNotThrow(()=>checkKeys(keys));
  for(const k of [null,{}, {...keys,PH_ACCESS:keys.PH_REFRESH},{...keys,PH_OWNER:'admin_dev_password'},{...keys,PH_RUNTIME:'a'.repeat(64)}])assert.throws(()=>checkKeys(k));
});
test('real Compose normalizes loopback-only topology without contacting a daemon or starting a service',()=>{
  const cli=process.env.PHARMACY_TEST_COMPOSE,compose=cli||'docker',prefix=cli?[]:['compose'];
  const config=k=>execFileSync(compose,[...prefix,...composeArgs,'config','--format','json'],{env:credentialsEnv(k),encoding:'utf8',stdio:['ignore','pipe','pipe']});
  const plan=JSON.parse(config(keys));
  assert.equal(verifyPlan(plan,keys).endpoint,'http://127.0.0.1:18770');
  assert.equal(plan.services.backend.healthcheck.test[1].includes('/ready'),true);
  assert.ok(plan.services['runtime-grants'].command.includes('/setup/rc1-clean-writer.sql'));
  for(const mutate of [
    p=>{p.services.nginx.ports[0].host_ip='0.0.0.0';},p=>{p.services.postgres.ports=[{target:5432,published:'5432'}];},
    p=>{p.services.backend.environment.DATABASE_URL=p.services.migrate.environment.DATABASE_URL;},
    p=>{p.services.backend.environment.PHARMACY_FINANCE_PROFILE='TEST_ONLY_V1';},
    p=>{p.services.backend.environment.JWT_ACCESS_SECRET='local-dev-access-secret';},
    p=>{delete p.services.backend.depends_on['originals-init'];},
  ]){const bad=structuredClone(plan);mutate(bad);assert.throws(()=>verifyPlan(bad,keys));}
  const missing={...keys};delete missing.PH_OWNER;assert.throws(()=>config(missing));
});
