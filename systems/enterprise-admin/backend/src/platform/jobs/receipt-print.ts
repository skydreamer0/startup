import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import type { RequestScope } from '../access/request-context';
import { withWorkerScope } from './worker-scope';

// Internal only. The future paired device adapter must verify the approved
// preview bytes against this hash. No printer address, raw commands or HTML.
const intent = z.strictObject({
  id:z.uuidv4(),orderId:z.uuid(),deviceId:z.uuidv4(),documentSha256:z.string().length(64).regex(/^[0-9a-f]+$/),
});
type Intent = Readonly<z.infer<typeof intent>>;
type State = 'READY' | 'CANCELLED' | 'UNKNOWN' | 'ACCEPTED_UNVERIFIED';
type Handoff = (request:Intent, signal:AbortSignal) => Promise<unknown>;
const conflict = () => new AppError(409,'Check original print intent','PRINT_INTENT_CONFLICT');
const scoped = <T>(s:RequestScope, work:(tx:Prisma.TransactionClient, recheck:()=>Promise<void>)=>Promise<T>) =>
  withWorkerScope(s,['manage:pos'],work,'ReadCommitted');

async function lockIntent(tx:Prisma.TransactionClient, s:RequestScope, request:Intent) {
  const [row] = await tx.$queryRaw<{state:State}[]>`SELECT state FROM receipt_device_intents
    WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} AND owner_id=${s.actorId}
      AND id=${request.id}::uuid AND device_id=${request.deviceId}::uuid
      AND order_id=${request.orderId} AND document_sha256=${request.documentSha256} FOR UPDATE`;
  if (!row) throw conflict();
  return row.state;
}

// Lock in the same order as the refund writer. A fresh statement after a
// wait must see the committed payment/refund facts, not just a status flag.
async function lockSale(tx:Prisma.TransactionClient, s:RequestScope, orderId:string) {
  const [order] = await tx.$queryRaw<{id:string}[]>`SELECT id FROM orders
    WHERE id=${orderId} AND tenant_id=${s.tenantId} AND store_id=${s.storeId} FOR UPDATE`;
  if (!order) throw conflict();
}

async function paidSale(tx:Prisma.TransactionClient, s:RequestScope, orderId:string) {
  const [order] = await tx.$queryRaw<{id:string}[]>`WITH payments AS MATERIALIZED (
      SELECT amount FROM order_payments
      WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} AND order_id=${orderId}
      ORDER BY id FOR SHARE
    )
    SELECT o.id FROM orders o
    WHERE o.id=${orderId} AND o.tenant_id=${s.tenantId} AND o.store_id=${s.storeId}
      AND o.order_type='WALK_IN' AND o.status='completed' AND o.payment_status='paid'
      AND o.total_amount=(SELECT sum(amount) FROM payments
        HAVING count(*)>0 AND bool_and(amount>=0 AND amount<'Infinity'::numeric))
      AND NOT EXISTS (SELECT 1 FROM refund_facts r WHERE
        (r.tenant_id,r.store_id,r.order_id)=(o.tenant_id,o.store_id,o.id))`;
  if (!order) throw conflict();
}

export function prepareReceiptPrint(s:RequestScope, input:Intent) {
  const request = intent.parse(input);
  return scoped(s, async (tx,recheck) => {
    await lockSale(tx,s,request.orderId);
    await paidSale(tx,s,request.orderId);
    await recheck();
    await tx.$executeRaw`INSERT INTO receipt_device_intents
      (id,tenant_id,store_id,owner_id,order_id,device_id,document_sha256)
      VALUES(${request.id}::uuid,${s.tenantId},${s.storeId},${s.actorId},${request.orderId},
        ${request.deviceId}::uuid,${request.documentSha256}) ON CONFLICT DO NOTHING`;
    const state = await lockIntent(tx,s,request);
    await recheck();
    return state;
  });
}

export function readReceiptPrint(s:RequestScope, input:Intent) {
  const request = intent.parse(input);
  return scoped(s, async (tx,recheck) => {
    const state = await lockIntent(tx,s,request);
    await recheck();
    return state;
  });
}

function transition(s:RequestScope, request:Intent, next:Exclude<State,'READY'>) {
  return scoped(s, async (tx,recheck) => {
    if (next==='UNKNOWN') await lockSale(tx,s,request.orderId);
    const current = await lockIntent(tx,s,request);
    if (next==='UNKNOWN' && current==='READY') await paidSale(tx,s,request.orderId);
    await recheck();
    const expected = next==='ACCEPTED_UNVERIFIED' ? 'UNKNOWN' : 'READY';
    if (current !== expected) return {won:false,state:current};
    const n = await tx.$executeRaw`UPDATE receipt_device_intents SET state=${next}
      WHERE id=${request.id}::uuid AND tenant_id=${s.tenantId} AND store_id=${s.storeId}
        AND owner_id=${s.actorId} AND state=${expected}`;
    if (n!==1) throw conflict();
    return {won:true,state:next};
  });
}

export async function cancelReceiptPrint(s:RequestScope, input:Intent) {
  return (await transition(s,intent.parse(input),'CANCELLED')).state;
}

export async function handoffReceiptPrint(s:RequestScope, input:Intent, adapter:Handoff, timeoutMs=5_000):Promise<State> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>5_000) throw new RangeError('Invalid print timeout');
  const request = Object.freeze(intent.parse(input));
  // Commit UNKNOWN *before* invoking the adapter. If the worker dies on either
  // side of that call, no restart/replay (including a new key) can print twice.
  const claim = await transition(s,request,'UNKNOWN');
  if (!claim.won) return claim.state;
  const controller = new AbortController();
  let timer:NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<null>(resolve => {
      timer=setTimeout(()=>{controller.abort();resolve(null);},timeoutMs);
    });
    const ack = await Promise.race([adapter(request,controller.signal),timeout]);
    const accepted = intent.extend({status:z.literal('ACCEPTED_UNVERIFIED')}).safeParse(ack);
    if (controller.signal.aborted || !accepted.success || accepted.data.id!==request.id ||
        accepted.data.deviceId!==request.deviceId || accepted.data.documentSha256!==request.documentSha256 ||
        accepted.data.orderId!==request.orderId) return 'UNKNOWN';
    return (await transition(s,request,'ACCEPTED_UNVERIFIED')).state;
  } catch {
    return 'UNKNOWN';
  } finally {
    clearTimeout(timer);
  }
}
