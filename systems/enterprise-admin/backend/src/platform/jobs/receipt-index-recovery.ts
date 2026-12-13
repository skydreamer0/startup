import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';
import { requireRequestScope, type RequestScope } from '../access/request-context';
import { assertRuntimeRole } from '../access/runtime-role';
import { claimAndPost } from '../commands/result-repository';
import { scopedCommandIdentity } from '../commands/unit-of-work';
import { verifiedReceiptCommand } from './receipt-source';
import { assertRecoveryWritesAllowed, prepareRecoveryRuntime } from '../recovery/runtime-hold';
import { withWorkerScope } from './worker-scope';

// Internal operator interface only. The worker cannot call it with its service
// identity. No URL, actor, queue, free text, effect or executable is accepted.
const kind = 'RECEIPT_INDEX_RECOVERY';
const resourceType = 'receipt.posted.v1';
const recoveryReasons = ['LOCAL_WORKER_RESTORED', 'INDEX_WRITE_RESTORED'] as const;
const id = z.uuid().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const command = z.strictObject({
  action: z.literal('RECOVER_RECEIPT_INDEX'),
  commandId: id,
  eventId: id,
  sourceCommandId: id,
  expectedFence: z.literal(5),
  reason: z.enum(recoveryReasons),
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
    // The shared scope rechecks after the final read or write, including replay.
    return work({ tx, scope, recheck });
  });
}

function identity(scope: RequestScope, input: Command) {
  const { commandId, action, eventId, expectedFence, reason, sourceCommandId } = input;
  return scopedCommandIdentity({ scope, commandId, kind, expectedRevision: expectedFence,
    payloadVersion: 2, resultVersion: 2, payload: { action, eventId, expectedFence, reason, sourceCommandId } });
}

// Only check detached successes for a verified DEAD event with no visible
// projection, audit or command. A receipt and audit can both point to another
// event after a partial restore. Neither link rules out the original intent.
// Page on the tenant/kind/command unique key. Normal hits never run this scan.
async function assertNoDetachedRecovery(tx: Tx, scope: RequestScope, eventId: string, sourceCommandId: string) {
  const pageSize = 128;
  let after: string | undefined;
  for (;;) {
    const rows: { actorId: string | null; commandId: string; payloadHash: string }[] = await tx.$queryRaw`
      SELECT actor_id AS "actorId", command_id AS "commandId", payload_hash AS "payloadHash"
      FROM checkout_commands
      WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId}
        AND kind=${kind} AND status='SUCCEEDED'
        ${after === undefined ? Prisma.empty : Prisma.sql`AND command_id > ${after}`}
      ORDER BY command_id LIMIT ${pageSize}`;
    for (const { actorId, commandId, payloadHash } of rows) {
      if (!actorId) continue; // No actor-bound intent can be reconstructed.
      for (const reason of recoveryReasons) {
        const original = identity({ ...scope, actorId }, { action: 'RECOVER_RECEIPT_INDEX',
          commandId, eventId, sourceCommandId, expectedFence: 5, reason });
        if (original.payloadHash === payloadHash) throw inconsistent();
      }
    }
    if (rows.length < pageSize) return;
    after = rows[rows.length - 1].commandId;
  }
}

const receipt = z.strictObject({ eventId: id, sourceCommandId: id, expectedFence: z.literal(5),
  indexedAt: z.iso.datetime({ precision: 3 }), auditId: id });

async function source({ tx, scope, recheck }: Context, eventId: string, mode: 'inspect' | 'project' = 'inspect') {
  // Only a confirmed DEAD event can be an operator target. An inspection
  // may wait for a winner, so read the three facts in a fresh statement.
  const lock = mode === 'project' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`;
  const [event] = await tx.$queryRaw<{ command_id: string }[]>`
    SELECT command_id FROM receipt_posted_events
    WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND event_id=${eventId}
      AND state='DEAD' AND fence=5 AND lease_owner IS NULL AND lease_until IS NULL ${lock}`;
  await recheck();
  if (!event || !await verifiedReceiptCommand(tx, scope, eventId, event.command_id)) {
    throw new AppError(409, '請重新核對本店收貨事件及停止原因。', 'RECEIPT_INDEX_NOT_RECOVERABLE');
  }
  await recheck();
  const sourceCommandId = event.command_id;
  // Match the independent facts by scope and event first. Joining on their
  // purported command or actor would hide exactly the drift we must detect.
  const rows = await tx.$queryRaw<{
    indexedAt: Date | null; auditId: string | null; reason: string | null;
    oldValue: string | null; newValue: string | null; actorId: string | null;
    commandId: string | null; payloadHash: string | null; result: Prisma.JsonValue; matched: boolean | null;
  }[]>`
    SELECT i.indexed_at AS "indexedAt", a.id AS "auditId", a.reason, a.old_value AS "oldValue", a.new_value AS "newValue",
      r.actor_id AS "actorId", r.command_id AS "commandId", r.payload_hash AS "payloadHash", r.result,
      (r.actor_id=a.user_id AND r.command_id=a.command_id AND r.status='SUCCEEDED'
        AND r.payload_version=2 AND r.result_version=2 AND r.completed_at IS NOT NULL
        AND r.expected_revision=e.fence AND r.order_id IS NULL) AS matched
    FROM receipt_posted_events e
    LEFT JOIN receipt_posted_index i ON (i.tenant_id,i.store_id,i.event_id)=(e.tenant_id,e.store_id,e.event_id)
    LEFT JOIN audit_logs a ON (a.tenant_id,a.store_id,a.resource_id)=(e.tenant_id,e.store_id,e.event_id)
      AND a.resource_type=${resourceType} AND a.action='RECOVER_RECEIPT_INDEX'
    LEFT JOIN checkout_commands r ON (r.tenant_id,r.store_id)=(e.tenant_id,e.store_id)
      AND r.kind=${kind} AND (r.result->>'eventId'=e.event_id OR r.result->>'sourceCommandId'=e.command_id)
    WHERE e.tenant_id=${scope.tenantId} AND e.store_id=${scope.storeId} AND e.event_id=${eventId}
    LIMIT 2`;
  if (rows.length !== 1) throw inconsistent();
  const [row] = rows;
  if (!row.indexedAt) {
    if (row.auditId !== null || row.commandId !== null) throw inconsistent();
    await assertNoDetachedRecovery(tx, scope, eventId, sourceCommandId);
    return { sourceCommandId, proof: null };
  }
  const request = command.safeParse({ action: 'RECOVER_RECEIPT_INDEX', commandId: row.commandId,
    eventId, sourceCommandId, expectedFence: 5, reason: row.reason });
  const saved = receipt.safeParse(row.result);
  if (!row.matched || !row.actorId || !row.actorId.trim() || !request.success || !saved.success
      || saved.data.eventId !== eventId || saved.data.sourceCommandId !== sourceCommandId
      || saved.data.indexedAt !== row.indexedAt.toISOString() || saved.data.auditId !== row.auditId) throw inconsistent();
  const author = { ...scope, actorId: row.actorId };
  const key = identity(author, request.data);
  const expected = trail(author, request.data, saved.data.indexedAt);
  if (row.payloadHash !== key.payloadHash || row.oldValue !== expected.oldValue || row.newValue !== expected.newValue) {
    throw inconsistent();
  }
  return { sourceCommandId, proof: { key, result: saved.data } };
}

export function inspectDeadReceiptIndex(eventId: string) {
  return operator(async ctx => {
    const row = await source(ctx, id.parse(eventId));
    return { eventId, sourceCommandId: row.sourceCommandId, expectedFence: 5 as const,
      status: row.proof ? 'INDEX_PRESENT' as const : 'AWAITING_RECOVERY' as const };
  });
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
  const original = await source(ctx, eventId, 'project');
  if (original.sourceCommandId !== sourceCommandId) throw inconsistent();
  if (original.proof) throw new AppError(409, '索引已存在，請查回原操作。', 'RECEIPT_INDEX_ALREADY_PRESENT');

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

async function execute(raw: unknown, submit: boolean) {
  const input = command.parse(raw);
  return operator(async ctx => {
    const { tx, scope } = ctx;
    const { commandId, eventId } = input;
    const key = identity(scope, input);
    if (submit) await claimAndPost(tx, key, () => project(ctx, input), undefined, undefined, async () => {
      // The shared replay key includes the envelope version and revision. A
      // damaged copy can miss that key even though the original digest matches.
      // Lock only an exact, successful match; never fetch another actor's result.
      await ctx.recheck();
      const [damaged] = await tx.$queryRaw<{ damaged: boolean }[]>`SELECT true AS damaged
        FROM checkout_commands
        WHERE tenant_id=${scope.tenantId} AND store_id=${scope.storeId} AND actor_id=${scope.actorId}
          AND kind=${kind} AND command_id=${commandId} AND payload_hash=${key.payloadHash}
          AND status='SUCCEEDED' AND result_version=${key.resultVersion}
          AND (payload_version IS DISTINCT FROM ${key.payloadVersion}
            OR expected_revision IS DISTINCT FROM ${key.expectedRevision})
        FOR SHARE`;
      await ctx.recheck();
      if (damaged) throw inconsistent();
    });
    const saved = await tx.checkoutCommand.findFirst({ where: { ...scope, kind, commandId },
      select: { status: true, payloadHash: true } });
    if (!saved || saved.status !== 'SUCCEEDED') {
      if (submit) throw inconsistent();
      return { commandId, status: 'UNKNOWN' as const };
    }
    if (saved.payloadHash !== key.payloadHash) throw new AppError(409, '原命令內容不符。', 'COMMAND_PAYLOAD_CONFLICT');
    const { proof } = await source(ctx, eventId);
    if (!proof || proof.key.actorId !== scope.actorId || proof.key.commandId !== commandId
        || proof.key.payloadHash !== key.payloadHash) throw inconsistent();
    return { commandId, status: 'SUCCEEDED' as const, payloadHash: key.payloadHash, resultVersion: 2 as const, result: proof.result };
  });
}

export const recoverDeadReceiptIndex = (input: Command) => execute(input, true);
export const lookupReceiptIndexRecovery = (input: Command) => execute(input, false);
