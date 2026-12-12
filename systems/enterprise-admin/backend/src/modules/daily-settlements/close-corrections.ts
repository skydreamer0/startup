import { z } from 'zod';
import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { requireCapability } from '../../platform/access/capabilities';
import {activePolicy,guardPostingDay,policyOffice} from '../store-policy/public';

import { correctionBody as correction } from '../../kernel/v1/register.generated';
const action='STORE_DAY_CASH_COUNT_CORRECTION',resourceType='StoreDayClose';
export { correction };

export async function closeCorrections(day:string,input?:unknown){
 const date=z.iso.date().parse(day),s=requireRequestScope(),req=input===undefined?null:correction.parse(input);
 return withScopedTransaction(s,async tx=>{
  await requireCapability(tx,s,req?'manage:shifts':'read:shifts');
  let policyId:string|undefined;
  if(req){
   policyId=(await activePolicy(tx,s))?.id;
   if(!policyId||await policyOffice(tx,s)!=='OWNER')throw new AppError(403,'日結更正須由門市負責人以密碼登入核准');
   await guardPostingDay(tx,s,date,true);
  }
  const [close]=await tx.$queryRaw<{id:string;fingerprint:string;net:string}[]>`SELECT id,encode(sha256(convert_to(snapshot::text,'UTF8')),'hex') AS fingerprint,snapshot->>'netCash' AS net
   FROM store_day_closes WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} AND business_date=${date}::date`;
  if(!close)throw new AppError(409,'僅可更正已關帳的紀錄');
  const rows=await tx.auditLog.findMany({where:{tenantId:s.tenantId,storeId:s.storeId,action,resourceType,resourceId:close.id},
   select:{id:true,userId:true,commandId:true,oldValue:true,newValue:true,reason:true,createdAt:true}});
  const entries=rows.map(row=>({...row,version:JSON.parse(row.newValue!) as {revision:number;cashNet:string;evidenceRef:string;policyId:string}})).sort((a,b)=>a.version.revision-b.version.revision);
  if(!req)return {closeId:close.id,fingerprint:close.fingerprint,entries,originalCashNet:close.net,amendedCashNet:entries[entries.length-1]?.version.cashNet??close.net};
  if(req.closeId!==close.id || req.fingerprint!==close.fingerprint)throw new AppError(409,'結帳識別或內容不符');
  const prior=entries.find(r=>r.commandId===req.id),revision=req.expectedRevision+1;
  if(prior) {
   if(prior.userId!==s.actorId||prior.version.revision!==revision||prior.version.cashNet!==req.correctedCashNet||prior.version.evidenceRef!==req.evidenceRef||prior.reason!==req.reason)
    throw new AppError(409,'同一識別碼不可改寫更正');
   return {id:req.id,revision};
  }
  if(entries.length!==req.expectedRevision)throw new AppError(409,'更正歷史已更新');
  const oldValue=entries[entries.length-1]?.version.cashNet??close.net;
  await tx.auditLog.create({data:{id:req.id,tenantId:s.tenantId,storeId:s.storeId,userId:s.actorId,action,resourceType,resourceId:close.id,commandId:req.id,reason:req.reason,oldValue,
   newValue:JSON.stringify({revision,cashNet:req.correctedCashNet,evidenceRef:req.evidenceRef,policyId,sourceFingerprint:close.fingerprint})}});
  return {id:req.id,revision};
 });
}
