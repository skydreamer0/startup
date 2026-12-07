import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tenantContext} from '../src/lib/tenant.context';
import { changePolicy as post,history as readHistory,activePolicy } from '../src/modules/store-policy/repository';
import { proposalDefaults } from '../src/modules/store-policy/rules';
import { withScopedTransaction } from '../src/platform/access/scoped-db';
import { basePrisma } from '../src/lib/prisma';
async function main(){
 const [tenantId,owner,supervisor,other]=process.argv.slice(2),scope=(actorId:string)=>({tenantId,storeId:tenantId,actorId});
 type S=ReturnType<typeof scope>;
 const strong=<T>(s:S,f:()=>Promise<T>)=>tenantContext.run({...s,plan:'pro',passwordAuthenticated:true},f);
 const changePolicy=(s:S,c:unknown)=>strong(s,()=>post(s,c)),history=(s:S)=>strong(s,()=>readHistory(s));
 await assert.rejects(readHistory(scope(owner))); // unverified login cannot inherit appointment
 const id=randomUUID(),draft={id,kind:'PROPOSE',expectedRevision:0,rules:proposalDefaults,reason:'Synthetic only'};
 const read=(actor:string)=>withScopedTransaction(scope(actor),tx=>activePolicy(tx,scope(actor)));
 assert.equal(await read(owner),null);await assert.rejects(history(scope(other)));await assert.rejects(changePolicy(scope(other),draft));
 assert.deepEqual(await changePolicy(scope(supervisor),draft),{id,revision:1});assert.equal(await read(supervisor),null);
 assert.equal((await changePolicy(scope(supervisor),draft)).revision,1);
 await assert.rejects(changePolicy(scope(supervisor),{...draft,reason:'Different'}));
 const grant={id:randomUUID(),expectedRevision:1,kind:'ACTIVATE',proposalId:id,reason:'Reviewed synthetic trial'};
 await assert.rejects(changePolicy(scope(supervisor),grant));await changePolicy(scope(owner),grant);
 assert.deepEqual(await read(owner),{id,rules:proposalDefaults});
 await assert.rejects(withScopedTransaction(scope(owner),tx=>tx.$executeRaw`UPDATE store_policy_events SET reason='rewrite'`));
 await assert.rejects(withScopedTransaction(scope(owner),tx=>tx.$executeRaw`UPDATE store_policy_officers SET office='OWNER'`));
 await changePolicy(scope(owner),{id:randomUUID(),expectedRevision:2,kind:'REVOKE',proposalId:id,reason:'Trial ended'});
 assert.equal(await read(owner),null);assert.equal((await history(scope(owner))).events.length,3);
 console.log('POLICY_RUNTIME_PASS: no default authority, scoped appointment, proposal/replay/conflict, owner activation, immutable history, revocation');
}
main().finally(()=>basePrisma.$disconnect()).catch(e=>{console.error(e);process.exitCode=1});
