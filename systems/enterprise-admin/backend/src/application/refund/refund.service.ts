import { matchesPostedAmounts } from '../../kernel/money/posted-sale';
import { addExactDecimals } from '../../kernel/common/exact-decimal.generated';
import { allocateAmount, remainingAfterRefund } from '../../kernel/money/amounts';
import { systemClock, taipeiBusinessDay, type Clock } from '../../lib/business-day';
import { AppError } from '../../lib/errors';
import { allocationPolicy, CURRENCY, POLICY_VERSION, testFinanceEnabled } from '../../lib/test-finance-policy';
import { requireCapability } from '../../platform/access/capabilities';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { executeScopedCommand, readScopedCommand, type CommandScope, type CommandTransaction } from '../../platform/commands/unit-of-work';
import { activePolicy,guardPostingDay,originalPolicy,policyOffice } from '../../modules/store-policy/public';
import { checkRefundWindow,policyVersion as versionOf } from '../../modules/store-policy/public';
import {requireHeldReceiptScope,type RecoveryRuntime} from '../../platform/recovery/runtime-hold';
import { refundBody, refundReceipt, type RefundRequest } from './refund.schema.generated';

const kind = 'SALE_REFUND';
const capability = ['manage:pos', 'register:refund'] as const;
const money = (amount: string) => ({ currency: CURRENCY, amount });

async function postingPolicy(tx:CommandTransaction,scope:CommandScope) {
  if (testFinanceEnabled()) return {test:true as const};
  const enrolled=await activePolicy(tx,scope);
  if (!enrolled) throw new AppError(403, '尚未有門市負責人啟用的退款政策', 'FINANCE_PROFILE_DISABLED');
  const office=await policyOffice(tx,scope);
  if(!office) throw new AppError(403,'限門市主管退款','REFUND_SUPERVISOR_REQUIRED');
  return {test:false as const,office};
}

function remaining(original: string, refunded: string, requested = '0') {
  try {
    return remainingAfterRefund(money(original), money(refunded), money(requested)).amount;
  } catch {
    throw new AppError(409, '金額超過可退款額，請重新查詢', 'REFUND_AMOUNT_EXCEEDED');
  }
}

async function balances(tx: CommandTransaction, scope: CommandScope, orderId: string) {
  const { tenantId, storeId } = scope;
  // All refunds of an order serialize, including those on different lines/payments.
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM orders
    WHERE id = ${orderId} AND tenant_id = ${tenantId} AND store_id = ${storeId} FOR UPDATE`;
  if (!locked.length) throw new AppError(404, '找不到訂單');
  const where = { tenantId, storeId };
  const order = await tx.order.findFirstOrThrow({ where: { ...where, id: orderId }, select: {
    businessDate: true, status: true, paymentStatus: true, totalAmount: true, discountAmount: true, financePolicyVersion: true,
    items: { where, select: { id: true, productId: true, quantity: true, netAmount: true,
      unitPrice: true, finalUnitPrice: true, discountRate: true, discountRateExact: true }, orderBy: { id: 'asc' } },
    payments: { where, select: { id: true, method: true, amount: true }, orderBy: { id: 'asc' } },
  } });
  const mode=await postingPolicy(tx,scope);
  const version=order.financePolicyVersion;
  if (!version || (mode.test ? version!==POLICY_VERSION : !/^RC1:/.test(version)) || order.items.some(i => i.netAmount === null)) {
    throw new AppError(409, '缺少已過帳的退款政策或明細金額', 'REFUND_POLICY_UNAVAILABLE');
  }
  // A restored order can balance in aggregate yet overstate a line's
  // refundable amount. Check its distribution before deducting prior refunds.
  if (!matchesPostedAmounts(order)) {
    throw new AppError(409, '原單折讓、分攤或收款不符，請先核對', 'REFUND_SOURCE_UNSUPPORTED');
  }
  if (order.status !== 'completed' || !['paid', 'partially_refunded', 'refunded'].includes(order.paymentStatus)) {
    throw new AppError(409, '此交易狀態無法登記退款', 'REFUND_INELIGIBLE');
  }
  const rules=mode.test ? null : await originalPolicy(tx,scope,version.slice(4));
  if(!mode.test && (!order.businessDate || versionOf(version.slice(4))!==version || order.payments.length!==1))
    throw new AppError(409,'缺少原始付款事實或不支援混合付款退款','REFUND_SOURCE_UNSUPPORTED');
  const facts = await tx.refundFact.findMany({ where: { ...where, orderId },
    select: { orderItemId: true, paymentId: true, quantity: true, amount: true } });
  const lineUsage = new Map<string, { amount: string; quantity: number }>();
  const paymentUsage = new Map<string, string>();
  let totalRefunded = '0';
  for (const fact of facts) {
    const amount = fact.amount.toFixed();
    const line = lineUsage.get(fact.orderItemId) ?? { amount: '0', quantity: 0 };
    lineUsage.set(fact.orderItemId, { amount: addExactDecimals(line.amount, amount), quantity: line.quantity + fact.quantity });
    paymentUsage.set(fact.paymentId, addExactDecimals(paymentUsage.get(fact.paymentId) ?? '0', amount));
    totalRefunded = addExactDecimals(totalRefunded, amount);
  }
  return { orderId, revision: facts.length, currency: CURRENCY, policyVersion: version, mode,rules,saleDate:order.businessDate?.toISOString().slice(0,10),
    remainingAmount: remaining(order.totalAmount.toFixed(), totalRefunded),
    lines: order.items.map(item => {
      const prior = lineUsage.get(item.id);
      return { orderItemId: item.id, productId: item.productId, remainingQuantity: String(item.quantity - (prior?.quantity ?? 0)),
        remainingAmount: remaining(item.netAmount!.toFixed(), prior?.amount ?? '0') };
    }),
    payments: order.payments.map(payment => ({ paymentId: payment.id, method: payment.method,
      remainingAmount: remaining(payment.amount.toFixed(), paymentUsage.get(payment.id) ?? '0') })),
  };
}

/** Lookup by the entire printed receipt number only; do not expose customer, employee or account details. */
export function findRefundOriginal(scope:CommandScope,orderNumber:string){
  return withScopedTransaction(scope,async tx=>{
    for(const permission of capability)await requireCapability(tx,scope,permission);
    if(!await activePolicy(tx,scope)||!await policyOffice(tx,scope))throw new AppError(403,'限已登入之門市退款主管');
    const store={tenantId:scope.tenantId,storeId:scope.storeId};
    const order=await tx.order.findFirst({where:{...store,orderNumber,orderType:'WALK_IN',status:'completed',
      financePolicyVersion:{startsWith:'RC1:'}},select:{id:true,orderNumber:true,status:true,financePolicyVersion:true,
      totalAmount:true,discountAmount:true,paymentMethod:true,createdAt:true,
      items:{where:{...store,product:{tenantId:scope.tenantId}},orderBy:{id:'asc'},select:{
        id:true,productId:true,quantity:true,unitPrice:true,finalUnitPrice:true,product:{select:{id:true,name:true,sku:true}}}}}});
    if(!order)throw new AppError(404,'此門市找不到此原單');
    return order;
  });
}
export function refundOptions(scope: CommandScope, orderId: string) {
  return withScopedTransaction(scope, async tx => {
    for (const permission of capability) await requireCapability(tx, scope, permission);
    return balances(tx, scope, orderId);
  });
}

async function assertReceiptIdentity(tx: CommandTransaction, scope: CommandScope) {
  if (!testFinanceEnabled() && !await policyOffice(tx, scope)) {
    throw new AppError(403, '限已登入的門市主管');
  }
}
export async function refundResult(scope: CommandScope, commandId: string, recovery?:RecoveryRuntime) {
  if (recovery?.mode === 'RECOVERY_HOLD') {
    requireHeldReceiptScope(recovery, scope, kind);
    return readScopedCommand(scope, kind, commandId, capability);
  }
  return readScopedCommand(scope, kind, commandId, capability, assertReceiptIdentity);
}

export async function postRefund(scope: CommandScope, input: RefundRequest, clock: Clock = systemClock) {
  const request = refundBody.parse(input);
  const { commandId, expectedRevision, payloadVersion, ...payload } = request;
  return executeScopedCommand({ scope, kind, capability, commandId, expectedRevision, payloadVersion, resultVersion: 2,
    payload, assertReceiptAccess: assertReceiptIdentity }, async tx => {
      const { orderId, orderItemId, paymentId, amount, quantity, policyVersion, reason } = payload;
    const options = await balances(tx, scope, orderId);
    if (options.policyVersion!==policyVersion) throw new AppError(409,'原單政策版本不同','REFUND_POLICY_UNAVAILABLE');
    if (options.revision !== expectedRevision) throw new AppError(409, '退款紀錄已變更', 'STALE_REVISION');
    const item = options.lines.find(i => i.orderItemId === orderItemId);
    const payment = options.payments.find(p => p.paymentId === paymentId);
    if (!item || !payment) throw new AppError(409, '指定的明細或付款不屬於原單', 'REFUND_SOURCE_MISMATCH');
    const full = payload.wholeOrder === true;
    if(full && (options.mode.test || options.payments.length!==1)) throw new AppError(409,'整單原路退款僅支援門市政策內的單一付款');
    const funded = options.lines.filter(l=>l.remainingAmount!=='0');
    const lineFacts = full ? funded.map(l=>({orderItemId:l.orderItemId,quantity:l.remainingQuantity,amount:l.remainingAmount})) :
      [{orderItemId,quantity,amount}];
    if(full){
      if (!funded.length || funded[0].orderItemId!==orderItemId || funded[0].remainingQuantity!==quantity ||
          funded.some(l=>BigInt(l.remainingQuantity)<=0n) || funded.reduce((n,l)=>addExactDecimals(n,l.remainingAmount),'0')!==amount ||
          amount!==options.remainingAmount || amount!==payment.remainingAmount)
        throw new AppError(409,'整單金額與原單明細不符','REFUND_ALLOCATION_MISMATCH');
    }else{
    const unitsLeft = BigInt(item.remainingQuantity) - BigInt(quantity);
    if (unitsLeft < 0n) throw new AppError(409, '數量超過可退款數量', 'REFUND_QUANTITY_EXCEEDED');
    const shares = allocateAmount(money(item.remainingAmount), [
      { id: 'requested', weight: quantity }, { id: 'remaining', weight: String(unitsLeft) },
    ], {...allocationPolicy,version:policyVersion});
    if (shares.lines[0].amount !== amount) throw new AppError(409, '退款金額與所選數量的分攤不符', 'REFUND_ALLOCATION_MISMATCH');
    }
    remaining(payment.remainingAmount, '0', amount);
    const remainingAmount = remaining(options.remainingAmount, '0', amount);
    // A closed or ambiguous cashier shift cannot identify the drawer for this local refund.
    const shifts = await tx.$queryRaw<{ id: string; opened_at: Date }[]>`SELECT id,opened_at FROM shifts
      WHERE tenant_id = ${scope.tenantId} AND store_id = ${scope.storeId}
        AND staff_id = ${scope.actorId} AND status = 'OPEN' ORDER BY id LIMIT 2 FOR SHARE`;
    if (shifts.length !== 1) throw new AppError(409, '收銀員需有唯一的當班紀錄', 'REFUND_SHIFT_REQUIRED');
    const shiftId = shifts[0].id;
    let occurredAt = clock();
    const businessDate = taipeiBusinessDay(occurredAt).date;
    if(!options.mode.test && options.rules && options.saleDate){
      if (!options.rules.closing.overnight && taipeiBusinessDay(shifts[0].opened_at).date!==businessDate) throw new AppError(409,'請先交班，不可跨日沿用原班別','REFUND_SHIFT_REQUIRED');
      const lateException=checkRefundWindow(options.rules,options.saleDate,occurredAt,options.mode.office,reason);
      if (!options.rules.refund.partial && remainingAmount!=='0') throw new AppError(409,'門市政策不開放部分退款','PARTIAL_REFUND_DISABLED');
      await guardPostingDay(tx,scope,businessDate);
      occurredAt=clock(); // A blocked posting must not keep yesterday's drawer or refund-window decision.
      if(taipeiBusinessDay(occurredAt).date!==businessDate)
        throw new AppError(409,'退款等候期間已跨日，請核對當班後重新送出','REFUND_SHIFT_REQUIRED');
      if(lateException)await tx.auditLog.create({data:{tenantId:scope.tenantId,storeId:scope.storeId,userId:scope.actorId,commandId,
        action:'LATE_REFUND_APPROVED',resourceType:'Order',resourceId:orderId,reason,
        newValue:JSON.stringify({policyVersion,paymentId,amount,saleDate:options.saleDate,refundDate:businessDate})}});
    }
    const receipts: {refundId:string;orderItemId:string;quantity:string;amount:string}[]=[];
    for(const line of lineFacts){
    const fact = await tx.refundFact.create({ data: {
      ...scope, shiftId, orderId, orderItemId:line.orderItemId, paymentId, commandId, amount:line.amount, quantity: Number(line.quantity), method: payment.method,
      policyVersion, currency: CURRENCY, reason, occurredAt, businessDate: new Date(businessDate + 'T00:00:00.000Z'),
    } });
    receipts.push({...line,refundId:fact.id});
    }
    await tx.order.updateMany({ where: { id: orderId, tenantId: scope.tenantId, storeId: scope.storeId },
      data: { paymentStatus: remainingAmount === '0' ? 'refunded' : 'partially_refunded' } });
    return refundReceipt.parse({ refundId: receipts[0].refundId, ...(full?{lines:receipts}:{}), shiftId, orderId, orderItemId, paymentId, amount, quantity, method: payment.method, currency: CURRENCY,
      remainingAmount, revision: expectedRevision + lineFacts.length, policyVersion, occurredAt: occurredAt.toISOString(), businessDate });
  });
}
