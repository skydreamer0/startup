import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { tenantContext } from '../../lib/tenant.context';
import { AppError } from '../../lib/errors';
import type { RequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { policyRules, proposalDefaults, type Office } from './rules';
type Tx=Pick<Prisma.TransactionClient,'$queryRaw'|'$executeRaw'>;
type Scope=Readonly<RequestScope>;
type Event={id:string;revision:number;kind:'PROPOSE'|'ACTIVATE'|'REVOKE';proposal_id:string|null;actor_id:string;rules:unknown;reason:string;recorded_at:Date};
const fields={id:z.uuid(),expectedRevision:z.int().nonnegative().max(2147483646),reason:z.string().trim().min(1).max(300)};
export const changeBody=z.discriminatedUnion('kind',[
  z.strictObject({...fields,kind:z.literal('PROPOSE'),rules:policyRules}),
  z.strictObject({...fields,kind:z.literal('ACTIVATE'),proposalId:z.uuid()}),
  z.strictObject({...fields,kind:z.literal('REVOKE'),proposalId:z.uuid()}),
]);
export async function policyOffice(tx:Tx,s:Scope):Promise<Office|null>{
 const ctx=tenantContext.getStore();
 if(!ctx?.passwordAuthenticated || ctx.tenantId!==s.tenantId || ctx.storeId!==s.storeId || ctx.actorId!==s.actorId) return null;
 const [row]=await tx.$queryRaw<{office:Office}[]>`SELECT office FROM store_policy_officers
 WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} AND actor_id=${s.actorId} AND pharmacy_active_scope(tenant_id,store_id)`;
 return row?.office??null;
}
export async function activePolicy(tx:Tx,s:Scope){
 // Serialize the read with revocation/activation through the posting transaction.
 await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock_shared(hashtextextended(${'policy:'+s.tenantId+':'+s.storeId},0))`;
 const [row]=await tx.$queryRaw<{id:string;rules:unknown}[]>`WITH latest AS (
 SELECT kind,proposal_id FROM store_policy_events WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId}
 AND kind IN ('ACTIVATE','REVOKE') ORDER BY revision DESC LIMIT 1)
 SELECT e.id,e.rules FROM latest l JOIN store_policy_events e ON e.tenant_id=${s.tenantId} AND e.store_id=${s.storeId}
 AND e.kind='PROPOSE' AND e.id=l.proposal_id WHERE l.kind='ACTIVATE'`;
 return row?{id:row.id,rules:policyRules.parse(row.rules)}:null;
}
export async function originalPolicy(tx:Tx,s:Scope,id:string){
 const [row]=await tx.$queryRaw<{rules:unknown}[]>`SELECT p.rules FROM store_policy_events p WHERE p.tenant_id=${s.tenantId}
 AND p.store_id=${s.storeId} AND p.id=${id} AND p.kind='PROPOSE' AND EXISTS (SELECT FROM store_policy_events a
 WHERE a.tenant_id=p.tenant_id AND a.store_id=p.store_id AND a.proposal_id=p.id AND a.kind='ACTIVATE')`;
 if(!row) throw new AppError(409,'原單政策不存在','REFUND_POLICY_UNAVAILABLE');
 return policyRules.parse(row.rules);
}
export async function history(scope:Scope){
 return withScopedTransaction(scope,async tx=>{
 const office=await policyOffice(tx,scope); if(!office) throw new AppError(403,'限本店任命人員查閱');
 // Share the posting lock before taking either snapshot. An activation or
 // revocation cannot land between the history and its active proposal.
 const active=await activePolicy(tx,scope);
 const events=await tx.$queryRaw<Event[]>`SELECT * FROM store_policy_events WHERE tenant_id=${scope.tenantId}
 AND store_id=${scope.storeId} ORDER BY revision DESC`;
 await recheckOffice(tx,scope,office);
 return {events,office,defaults:proposalDefaults,active};
 });
}
async function recheckOffice(tx:Tx, scope:Scope, office:Office) {
 if (await policyOffice(tx,scope)!==office) {
   throw new AppError(403,'門市委任已變更，請重新核對','POLICY_OFFICE_REQUIRED');
 }
}

export async function changePolicy(s:Scope,raw:unknown){
 const c=changeBody.parse(raw);
 return withScopedTransaction(s,async tx=>{
 await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtextextended(${'policy:'+s.tenantId+':'+s.storeId},0))`;
 const office=await policyOffice(tx,s);
 if(!office || (c.kind!=='PROPOSE'&&office!=='OWNER')) throw new AppError(403,'須由門市負責人核准','POLICY_OFFICE_REQUIRED');
 const proposal=c.kind==='PROPOSE'?null:c.proposalId, rules=c.kind==='PROPOSE'?JSON.stringify(c.rules):null;
 const [prior]=await tx.$queryRaw<{same:boolean;revision:number}[]>`SELECT revision,
 (actor_id=${s.actorId} AND revision=${c.expectedRevision+1} AND kind=${c.kind} AND reason=${c.reason}
 AND proposal_id IS NOT DISTINCT FROM ${proposal}::text AND rules IS NOT DISTINCT FROM ${rules}::jsonb) AS same
 FROM store_policy_events WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} AND id=${c.id}`;
 if(prior){
   if(!prior.same)throw new AppError(409,'操作識別碼已用於不同內容');
   await recheckOffice(tx,s,office);
   return {id:c.id,revision:prior.revision};
 }
 const [last]=await tx.$queryRaw<{revision:number}[]>`SELECT revision FROM store_policy_events
 WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} ORDER BY revision DESC LIMIT 1`;
 if((last?.revision??0)!==c.expectedRevision)throw new AppError(409,'設定已更新，請重新讀取');
 if(c.kind==='ACTIVATE'){
 const [p]=await tx.$queryRaw<{rules:unknown}[]>`SELECT rules FROM store_policy_events WHERE tenant_id=${s.tenantId}
 AND store_id=${s.storeId} AND id=${proposal} AND kind='PROPOSE' AND revision=${c.expectedRevision}`;
 if(!p) throw new AppError(409,'僅可核准最新提案'); policyRules.parse(p.rules);
 }
 if(c.kind==='REVOKE'&&(await activePolicy(tx,s))?.id!==proposal)throw new AppError(409,'指定版本未啟用');
 await tx.$executeRaw`INSERT INTO store_policy_events(tenant_id,store_id,revision,id,actor_id,kind,proposal_id,rules,reason)
 VALUES(${s.tenantId},${s.storeId},${c.expectedRevision+1},${c.id},${s.actorId},${c.kind},${proposal},${rules}::jsonb,${c.reason})`;
 await recheckOffice(tx,s,office);
 return {id:c.id,revision:c.expectedRevision+1};
 });
}

export async function guardPostingDay(tx:Tx,s:Scope,day:string,closing=false) {
 const key='day:'+s.tenantId+':'+s.storeId+':'+day;
 await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtextextended(${key},0))`;
 if (!closing) {
 const [closed]=await tx.$queryRaw<{id:string}[]>`SELECT id FROM store_day_closes
 WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} AND business_date=${day}::date`;
 if(closed) throw new AppError(409,'本營業日已關帳','DAY_ALREADY_CLOSED');
 }
}

// Once a shop has operated on an approved policy, revocation cannot silently
// restore the pre-trial unversioned sale/refund path.
export async function hasEnrolledBefore(tx:Tx,s:Scope) {
 const [p]=await tx.$queryRaw<{seen:boolean}[]>`SELECT EXISTS (SELECT FROM store_policy_events WHERE
 tenant_id=${s.tenantId} AND store_id=${s.storeId} AND kind='ACTIVATE') AS seen`;
 return p.seen;
}
