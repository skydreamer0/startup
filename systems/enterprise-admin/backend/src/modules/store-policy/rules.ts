import { z } from 'zod';
import { taipeiBusinessDay } from '../../lib/business-day';
import { AppError } from '../../lib/errors';

// Only implemented combinations may be proposed, independently of the UI.
// These defaults are a *proposal*, never authority to post a transaction.
export const policyRules = z.strictObject({
  schema: z.literal(1),
  refund: z.strictObject({ windowDays: z.int().min(1).max(365),
    afterWindow: z.enum(['DENY','OWNER_WITH_REASON']), partial: z.boolean(),
    authority: z.literal('SUPERVISOR'), tender: z.literal('SINGLE_ORIGINAL'),
    physicalReturn: z.literal('SEPARATE') }),
  closing: z.strictObject({ timeZone: z.literal('Asia/Taipei'), cutoff: z.literal('00:00'),
    overnight: z.literal(false), requireReconciliation: z.literal(true),
    authority: z.literal('SUPERVISOR'), correction: z.literal('OWNER_APPEND_ONLY') }),
  returns: z.strictObject({ destination: z.literal('QUARANTINE'), release: z.literal(false) }),
});
export type Rules = z.infer<typeof policyRules>;
export const proposalDefaults: Rules = {
  schema:1, refund:{windowDays:7,afterWindow:'OWNER_WITH_REASON',partial:true,
    authority:'SUPERVISOR',tender:'SINGLE_ORIGINAL',physicalReturn:'SEPARATE'},
  closing:{timeZone:'Asia/Taipei',cutoff:'00:00',overnight:false,requireReconciliation:true,
    authority:'SUPERVISOR',correction:'OWNER_APPEND_ONLY'},
  returns:{destination:'QUARANTINE',release:false},
};
export type Office = 'OWNER'|'SUPERVISOR';
export const policyVersion = (id: string) => 'RC1:'+z.uuid().parse(id);
export function checkRefundWindow(rules:Rules, saleDay:string, now:Date, office:Office|null, reason:string) {
  if (office!=='OWNER' && office!=='SUPERVISOR') throw new AppError(403,'限門市主管操作','REFUND_SUPERVISOR_REQUIRED');
  const days=(Date.parse(taipeiBusinessDay(now).date)-Date.parse(z.iso.date().parse(saleDay)))/86_400_000;
  if (!Number.isInteger(days)||days<0) throw new AppError(409,'原交易日期無法核對','REFUND_DATE_INVALID');
  // Purchase date is day one; do not extend the window by the time of purchase.
  if (days>=rules.refund.windowDays && (rules.refund.afterWindow!=='OWNER_WITH_REASON'||office!=='OWNER'||!reason.trim())) {
    throw new AppError(403,'逾期退款需要門市負責人具名說明','REFUND_WINDOW_EXPIRED');
  }
  return days>=rules.refund.windowDays;
}
