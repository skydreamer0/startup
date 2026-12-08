import { Prisma, type Shift } from '@prisma/client';
import { AppError } from './errors';
import { aggregateOrderPayments } from './order-payment-totals';
import { paidShiftOrders, rejectLegacyRefunds, shiftRefundTotals } from './shift-refund-totals';
import type { RequestScope } from '../platform/access/request-context';

// Count original tender rows and use the payout drawer, not the original sale's drawer.
export async function verifyDrawerCount(tx:Prisma.TransactionClient, shift:Shift, counted:Prisma.Decimal.Value){
  const orders=await tx.order.findMany({where:{tenantId:shift.tenantId,storeId:shift.storeId,shiftId:shift.id,...paidShiftOrders},
    select:{status:true,totalAmount:true,payments:{where:{tenantId:shift.tenantId,storeId:shift.storeId},select:{method:true,amount:true}}}});
  rejectLegacyRefunds(orders);
  const {paymentBreakdown}=aggregateOrderPayments(orders);
  const refunds=await shiftRefundTotals(tx,shift.tenantId,shift);
  const expected=shift.openingCash.plus(paymentBreakdown.CASH??0).minus(refunds.byMethod.get('CASH')??0);
  if(!expected.equals(counted))throw new AppError(409,'班別實點現金與原收付款紀錄不符，請核對後再關帳','SHIFT_COUNT_MISMATCH');
}

export async function requireReconciledDrawers(tx:Prisma.TransactionClient, scope:RequestScope, day:string) {
  const start=new Date(day+'T00:00:00+08:00'),end=new Date(start.getTime()+86400000);
  const shifts=await tx.shift.findMany({where:{tenantId:scope.tenantId,storeId:scope.storeId,openedAt:{lt:end},
    OR:[{openedAt:{gte:start}},{closedAt:null},{closedAt:{gt:start}}]}});
  // Prisma stores opened_at as a UTC wall clock; bridge the raw timestamptz parameters explicitly.
  const [gaps]=await tx.$queryRaw<{found:boolean}[]>`SELECT EXISTS(SELECT FROM (
    SELECT shift_id FROM orders WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND business_date=${day}::date AND payment_status IN('paid','partially_refunded','refunded')
    UNION ALL SELECT shift_id FROM refund_facts WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND business_date=${day}::date) f
    WHERE NOT EXISTS(SELECT 1 FROM shifts s WHERE s.id=f.shift_id AND s.tenant_id=${scope.tenantId} AND s.store_id=${scope.storeId}
    AND s.opened_at >= (${start}::timestamptz AT TIME ZONE 'UTC') AND s.opened_at < (${end}::timestamptz AT TIME ZONE 'UTC'))) AS found`;
  if(gaps.found)throw new AppError(409,'有交易未歸入本營業日班別','SHIFT_NOT_RECONCILED');
  // Sequentially read inside the same posting transaction; no new totals ledger.
  for(const shift of shifts){
    if(shift.status!=='CLOSED'||!shift.closedAt||shift.closingCash===null)
      throw new AppError(409,'尚有班別未交班或未填實點金額','SHIFT_NOT_RECONCILED');
    await verifyDrawerCount(tx,shift,shift.closingCash);
  }
}
