import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';
import { requireRequestScope, type RequestScope } from '../access/request-context';
import { assertRuntimeRole } from '../access/runtime-role';
import { claimAndPost } from '../commands/result-repository';
import { assertRecoveryWritesAllowed, prepareRecoveryRuntime } from '../recovery/runtime-hold';
import { withWorkerScope } from './worker-scope';

// Internal operator interface only. The worker cannot call it with its service
// identity. No URL, actor, queue, free text, effect or executable is accepted.
const kind = 'RECEIPT_INDEX_RECOVERY';
const resourceType = 'receipt.posted.v1';
const id = z.uuid().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const command = z.strictObject({
  action: z.literal('RECOVER_RECEIPT_INDEX'),
  commandId: id,
  eventId: id,
  sourceCommandId: id,
  expectedFence: z.literal(5),
  reason: z.enum(['LOCAL_WORKER_RESTORED', 'INDEX_WRITE_RESTORED']),
}).refine(input => input.commandId !== input.sourceCommandId && input.commandId !== input.eventId);
type Command = z.infer<typeof command>;
type Tx = Prisma.TransactionClient;
type Context = { tx: Tx; scope: RequestScope; recheck: () => Promise<void> };
const inconsistent = () => new AppError(409, '請人工核對原收貨、索引及操作紀錄。', 'RECEIPT_INDEX_INCONSISTENT');

async function operator<T>(work: (ctx: Context) => Promise<T>) {
  const scope = requireRequestScope();
  const request = tenantContext.getStore();
  if (request?.passwordAuthenticated !== true || !Array.isArray(request.requestPermissions)
      || scope.storeId !== scope.tenantId) {
    throw new AppError(403, '限已授權的本店管理人員操作。');
  }
  return withWorkerScope(scope, ['read:reports', 'manage:reports'], async (tx, recheck) => {
    await assertRuntimeRole(tx);
    assertRecoveryWritesAllowed(await prepareRecoveryRuntime(tx));
    const result = await work({ tx, scope, recheck });
    // Includes replay and lookup. The command claim, index or audit may have waited.
    await recheck();
    return result;
  });
}

// Use the existing delivery and its committed command as the source. Never
// synthesise a missing event or infer a payload from a historical movement.
async function source({ tx, scope }: Context, eventId: string) {
  const [row] = await tx.$queryRaw<{ sourceCommandId: string; indexedAt: Date | null; audits: number; receipts: number }[]>`
    SELECT e.command_id AS "sourceCommandId", i.indexed_at AS "indexedAt",
      (SELECT count(*)::int FROM audit_logs a
        WHERE (a.tenant_id,a.store_id,a.resource_id)=(e.tenant_id,e.store_id,e.event_id)
          AND a.resource_type=${resourceType} AND a.action='RECOVER_RECEIPT_INDEX') AS audits,
      (SELECT count(*)::int FROM checkout_commands r
        WHERE (r.tenant_id,r.store_id)=(e.tenant_id,e.store_id)
          AND r.kind=${kind} AND r.result->>'eventId'=e.event_id) AS receipts
    FROM receipt_posted_events e
    JOIN receipt_deliveries d ON (d.id,d.tenant_id,d.store_id)=(e.event_id,e.tenant_id,e.store_id)
    JOIN checkout_commands c ON (c.command_id,c.tenant_id,c.store_id)=(e.command_id,e.tenant_id,e.store_id)
      AND c.kind='RECEIPT_DELIVERY' AND c.status='SUCCEEDED' AND c.completed_at IS NOT NULL
      AND c.payload_version=2 AND c.result_version=2 AND c.result->>'id'=d.id
      AND c.result->>'approvalId'=d.approval_id AND c.result->>'purchaseLineId'=d.purchase_line_id
      AND c.result ? 'movementId' AND c.result->>'movementId' IS NOT DISTINCT FROM d.movement_id
    LEFT JOIN receipt_posted_index i ON (i.event_id,i.tenant_id,i.store_id)=(e.event_id,e.tenant_id,e.store_id)
    WHERE e.tenant_id=${scope.tenantId} AND e.store_id=${scope.storeId} AND e.event_id=${eventId}
      AND e.state='DEAD' AND e.fence=5 AND e.lease_owner IS NULL AND e.lease_until IS NULL`;
  if (!row || !id.safeParse(row.sourceCommandId).success) {
    throw new AppError(409, '請重新核對本店收貨事件及停止原因。', 'RECEIPT_INDEX_NOT_RECOVERABLE');
  }
  // Check all three facts in one snapshot. An incomplete restore may
  // leave just the saved command, without either projection or audit.
  if (row.audits !== row.receipts || row.receipts !== (row.indexedAt ? 1 : 0)) throw inconsistent();
  return row;
}

export function inspectDeadReceiptIndex(eventId: string) {
  return operator(async ctx => {
    const row = await source(ctx, id.parse(eventId));
    return { eventId, sourceCommandId: row.sourceCommandId, expectedFence: 5 as const,
      status: row.indexedAt ? 'INDEX_PRESENT' as const : 'AWAITING_RECOVERY' as const };
  });
}

function identity(scope: RequestScope, input: Command) {
  const { commandId, action, eventId, expectedFence, reason, sourceCommandId } = input;
  const { actorId, storeId, tenantId } = scope;
  // The same sorted, closed JSON shape as scoped v2 commands, bound to the
  // observed fence. Use claimAndPost in the worker transaction, not a nested UoW.
  const canonical = { actorId, commandId, expectedRevision: expectedFence, kind,
    payload: { action, eventId, expectedFence, reason, sourceCommandId },
    payloadVersion: 2, resultVersion: 2, storeId, tenantId };
  const payloadHash = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  const { payload: _payload, ...key } = canonical;
  void _payload;
  return { ...key, payloadHash };
}

function trail(scope: RequestScope, input: Command, indexedAt: string) {
  const { actorId: userId, tenantId, storeId } = scope;
  const { action, commandId, reason, eventId: resourceId, sourceCommandId, expectedFence: fence } = input;
  return { tenantId, storeId, userId, resourceId, resourceType, action, commandId, reason,
    oldValue: JSON.stringify({ state: 'DEAD', fence, sourceCommandId, indexed: false }),
    newValue: JSON.stringify({ state: 'DEAD', fence, sourceCommandId, indexed: true, indexedAt }) };
}

async function project(ctx: Context, input: Command) {
  const { tx, scope: { tenantId, storeId }, recheck } = ctx;
  const { eventId, sourceCommandId, expectedFence } = input;
  await tx.$queryRaw`SELECT event_id FROM receipt_posted_events
    WHERE tenant_id=${tenantId} AND store_id=${storeId} AND event_id=${eventId} FOR UPDATE`;
  await recheck();
  const original = await source(ctx, eventId);
  if (original.sourceCommandId !== sourceCommandId) throw inconsistent();
  if (original.indexedAt) throw new AppError(409, '索引已存在，請查回原操作。', 'RECEIPT_INDEX_ALREADY_PRESENT');

  // Keep DEAD and fence 5 as durable history. The projection's existing PK
  // remains the sole consumer receipt. Never reset a lease or re-post delivery.
  const [row] = await tx.$queryRaw<{ indexed_at: Date }[]>`
    INSERT INTO receipt_posted_index(event_id,tenant_id,store_id)
    VALUES (${eventId},${tenantId},${storeId}) RETURNING indexed_at`;
  if (!row) throw inconsistent();
  await recheck();
  const indexedAt = row.indexed_at.toISOString();
  const audit = await tx.auditLog.create({ data: trail(ctx.scope, input, indexedAt), select: { id: true } });
  return { result: { eventId, sourceCommandId, expectedFence, indexedAt, auditId: audit.id } };
}

const receipt = z.strictObject({ eventId: id, sourceCommandId: id, expectedFence: z.literal(5),
  indexedAt: z.iso.datetime({ precision: 3 }), auditId: id });

async function execute(raw: unknown, submit: boolean) {
  const input = command.parse(raw);
  return operator(async ctx => {
    const { tx, scope } = ctx;
    const { commandId, eventId } = input;
    const key = identity(scope, input);
    if (submit) await claimAndPost(tx, key, () => project(ctx, input));
    const saved = await tx.checkoutCommand.findFirst({ where: { ...scope, kind, commandId } });
    if (!saved || saved.status !== 'SUCCEEDED') {
      if (submit) throw inconsistent();
      return { commandId, status: 'UNKNOWN' as const };
    }
    if (saved.payloadHash !== key.payloadHash) throw new AppError(409, '原命令內容不符。', 'COMMAND_PAYLOAD_CONFLICT');
    const parsed = receipt.safeParse(saved.result);
    if (saved.payloadVersion !== key.payloadVersion || saved.resultVersion !== key.resultVersion
        || saved.expectedRevision !== input.expectedFence || !saved.completedAt || saved.orderId !== null
        || !parsed.success || parsed.data.eventId !== eventId || parsed.data.sourceCommandId !== input.sourceCommandId) {
      throw inconsistent();
    }
    const original = await source(ctx, eventId);
    const result = parsed.data;
    const audit = await tx.auditLog.findFirst({ where: { id: result.auditId, ...trail(scope, input, result.indexedAt) },
      select: { id: true } });
    if (!audit || original.sourceCommandId !== input.sourceCommandId
        || original.indexedAt?.toISOString() !== result.indexedAt) throw inconsistent();
    return { commandId, status: 'SUCCEEDED' as const, payloadHash: key.payloadHash, resultVersion: 2 as const, result };
  });
}

export const recoverDeadReceiptIndex = (input: Command) => execute(input, true);
export const lookupReceiptIndexRecovery = (input: Command) => execute(input, false);
