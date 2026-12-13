import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  digest,
  commandUuid,
  readWatermark,
  draftWatermark,
  validateIdentity,
  saleSummary,
  type Identity,
  type Reservation,
} from './checkout-intent-identity';
export { prepareIntentSchema, reportIntentSchema } from './checkout-intent-identity';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import { requireCapability } from '../../platform/access/capabilities';
import { requireRequestScope, type RequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { confirmPostedSale } from './stored-sale';
import { policyOffice } from '../store-policy/public';

// A versioned command records the successful reservation; its result describes
// the sale's recovery state. Only POS_CHECKOUT can carry a posted sale.
const kind = 'POS_CHECKOUT_INTENT';
const originalKind = 'POS_CHECKOUT';
export const identifyIntentSchema = { body: z.strictObject({ originalCommandId: commandUuid }) };
export const resolveIntentSchema = {
  body: z.strictObject({
    decision: z.enum(['ORIGINAL_VERIFIED', 'NO_PAYMENT', 'PAYMENT_VERIFIED']),
    note: z.string().trim().min(1).max(300),
  }),
};
export const ackIntentSchema = { body: z.strictObject({ payloadHash: digest }) };
type Decision = z.infer<typeof resolveIntentSchema.body>;
type Meta = {
  shiftId: string;
  saleVersion: 1 | 2;
  status: 'PREPARED' | 'UNKNOWN' | 'CONFLICT' | 'SUCCEEDED' | 'RECONCILED' | 'ACKNOWLEDGED' | 'IDENTIFY' | 'LINKED';
  summary?: Awaited<ReturnType<typeof saleSummary>>;
  originalCommandId?: string;
  possibleOriginals?: { commandId: string; createdAt: string; status: string }[];
  matchSet?: string;
  reservationDigest?: string;
  touched?: string;
  decision?: Decision['decision'] | 'POST_REJECTED';
};
type Tx = Pick<Prisma.TransactionClient, 'checkoutCommand' | 'shift' | 'auditLog' | 'product' | 'order' | 'productPackageRevision' | '$queryRaw'>;
type Row = Prisma.CheckoutCommandGetPayload<object>;
export function durableCheckoutEnabled() {
  return process.env.PHARMACY_POS_DURABLE_RECOVERY === '1';
}
function enabled() {
  if (!durableCheckoutEnabled()) throw new AppError(404, '此入口未啟用');
}
const conflict = () => new AppError(409, '交易內容衝突，請主管核對原單及付款紀錄', 'COMMAND_PAYLOAD_CONFLICT');
const held = () => new AppError(409, '此筆付款須查回原單或由主管核對，請勿再次收款', 'CHECKOUT_REVIEW_REQUIRED');
const reloadRequired = () => new AppError(409, '請重新載入收銀頁並查核原交易，再開始新單', 'CHECKOUT_RELOAD_REQUIRED');

async function lock(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, key: string) {
  await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtextextended(${key},0))`;
}
async function lockCommand(tx: Tx, s: RequestScope, commandId: string) {
  await lock(tx, JSON.stringify([kind, s.tenantId, commandId]));
}
function meta(row: Row) {
  return row.result as unknown as Meta;
}
async function lockBasket(tx: Tx, s: RequestScope, b: Identity) {
  await lock(tx, JSON.stringify([kind, s.tenantId, s.storeId, s.actorId, b.shiftId, b.payloadHash]));
}
function alias(row: Row) {
  return ['IDENTIFY', 'LINKED'].includes(meta(row).status);
}
async function currentTransaction(tx: Tx) {
  const [row] = await tx.$queryRaw<{ xid: string }[]>`SELECT txid_current()::text AS xid`;
  return row.xid;
}
function rowFor(tx: Tx, s: RequestScope, commandId: string) {
  return tx.checkoutCommand.findFirst({ where: { kind, tenantId: s.tenantId, storeId: s.storeId, commandId } });
}
// Serialize v3 and v1/v2 on the same command ID, not on the physical stock hold.
// A manager's NO_PAYMENT decision must never reopen a key as a different sale.
export async function guardDeliveryCommand(tx: Pick<Tx, '$queryRaw'>, s: RequestScope, commandId: string) {
  await lock(tx, JSON.stringify([kind, s.tenantId, commandId]));
  const [existing] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM checkout_commands
    WHERE tenant_id=${s.tenantId} AND kind=${kind} AND command_id=${commandId}`;
  if (existing) throw conflict();
}

async function original(tx: Tx, s: RequestScope, commandId: string, actorId: string, allowUnattributed = false) {
  const sale = await tx.checkoutCommand.findFirst({
    where: {
      kind: originalKind,
      tenantId: s.tenantId,
      storeId: s.storeId,
      commandId,
      status: 'SUCCEEDED',
      OR: [
        { actorId, payloadVersion: { in: [1, 2] }, resultVersion: 1, expectedRevision: 0 },
        {
          actorId: null,
          payloadVersion: null,
          order: {
            ...(allowUnattributed ? {} : { financePolicyVersion: { startsWith: 'RC1:' } }),
            shift: { staffId: actorId, tenantId: s.tenantId, storeId: s.storeId },
          },
        },
      ],
    },
  });
  if (sale) {
    // The journal is a pointer, never an alternate receipt source. Verify
    // original payment and package evidence even for native retries/review.
    await confirmPostedSale(tx, sale.result, {
      tenantId: s.tenantId, storeId: s.storeId, orderId: sale.orderId, payloadHash: sale.payloadHash,
      packageCommand: sale.payloadVersion === 2 ? { scope: { ...s, actorId }, commandId, fresh: false } : undefined,
    });
  }
  return sale;
}
function owned(row: Row | null, s: RequestScope): Row {
  if (!row || row.actorId !== s.actorId) throw new AppError(404, '查無本人的交易紀錄');
  return row;
}
async function audit(tx: Tx, s: RequestScope, row: Row, change: Meta, reason?: string, attemptedHash?: string) {
  await tx.auditLog.create({
    data: {
      tenantId: s.tenantId,
      storeId: s.storeId,
      userId: s.actorId,
      action: 'POS_CHECKOUT_RECOVERY',
      commandId: row.commandId,
      resourceType: kind,
      resourceId: row.id,
      reason,
      oldValue: meta(row).status,
      newValue: JSON.stringify({
        status: change.status,
        decision: change.decision,
        originalCommandId: change.originalCommandId,
        attemptedHash,
      }),
    },
  });
}
async function evidence(tx: Tx, s: RequestScope, row: Row, change: Meta, reason?: string, attemptedHash?: string) {
  await audit(tx, s, row, change, reason, attemptedHash);
  return tx.checkoutCommand.update({
    where: { id: row.id },
    data: { result: { ...change, touched: await currentTransaction(tx) } },
  });
}
async function recordConflict(tx: Tx, s: RequestScope, row: Row, reason: string, attemptedHash: string) {
  const m = meta(row);
  if (m.status === 'RECONCILED' || m.status === 'LINKED') {
    await audit(tx, s, row, m, reason, attemptedHash);
    return row;
  }
  return evidence(tx, s, row, { ...m, status: 'CONFLICT' }, reason, attemptedHash);
}
async function describe(tx: Tx, s: RequestScope, submitted: Row) {
  const link = meta(submitted),
    isAlias = alias(submitted);
  const row = isAlias ? await rowFor(tx, s, link.originalCommandId!) : submitted;
  if (!row || row.actorId !== submitted.actorId || alias(row)) throw held();
  const { shiftId, saleVersion, status, decision, summary } = meta(row);
  const posted =
    status === 'SUCCEEDED' || status === 'ACKNOWLEDGED' || decision === 'ORIGINAL_VERIFIED'
      ? await original(tx, s, row.commandId, row.actorId!, decision === 'ORIGINAL_VERIFIED')
      : null;
  return {
    commandId: row.commandId,
    actorId: row.actorId,
    shiftId,
    payloadHash: posted?.payloadHash ?? row.payloadHash,
    ...(posted && posted.payloadHash !== row.payloadHash ? { reportedPayloadHash: row.payloadHash } : {}),
    payloadVersion: saleVersion,
    status: status === 'ACKNOWLEDGED' ? 'SUCCEEDED' : status,
    createdAt: row.createdAt,
    decision,
    summary: summary ?? null,
    ...(isAlias
      ? {
          submittedCommandId: submitted.commandId,
          needsIdentification: link.status === 'IDENTIFY',
          possibleOriginals: link.possibleOriginals,
        }
      : {}),
    ...(posted ? { result: posted.result } : {}),
  };
}
function activeWhere(s: RequestScope) {
  return {
    kind,
    tenantId: s.tenantId,
    storeId: s.storeId,
    OR: ['PREPARED', 'UNKNOWN', 'CONFLICT', 'SUCCEEDED', 'IDENTIFY'].map((status) => ({
      result: { path: ['status'], equals: status },
    })),
  };
}
async function insert(tx: Tx, s: RequestScope, b: Identity, status: Meta['status'], extras: Partial<Meta> = {}) {
  return tx.checkoutCommand.create({
    data: {
      ...s,
      kind,
      commandId: b.commandId,
      payloadHash: b.payloadHash,
      payloadVersion: 1,
      resultVersion: 1,
      status: 'SUCCEEDED',
      completedAt: new Date(),
      result: {
        status,
        shiftId: b.shiftId,
        saleVersion: b.payloadVersion,
        touched: await currentTransaction(tx),
        summary: await saleSummary(tx, s, b),
        ...extras,
      },
    },
  });
}
async function visibleOriginal(tx: Tx, s: RequestScope, commandId: string) {
  const prior = await original(tx, s, commandId, s.actorId);
  if (prior) return { ...prior, unattributed: false };
  // Pre-policy v1 accepted a colleague's shift without recording the operator.
  // Matching the cashier's drawer permits a review request, never an automatic receipt.
  const historical = await original(tx, s, commandId, s.actorId, true);
  if (historical) return { ...historical, unattributed: true };
  if (
    !prior &&
    (await tx.checkoutCommand.findFirst({
      where: { tenantId: s.tenantId, storeId: s.storeId, kind: originalKind, commandId },
      select: { id: true },
    }))
  )
    throw new AppError(404, '查無本人的交易紀錄');
  return null;
}
async function ownShift(tx: Tx, s: RequestScope, shiftId: string) {
  if (
    !(await tx.shift.findFirst({
      where: { id: shiftId, tenantId: s.tenantId, storeId: s.storeId, staffId: s.actorId },
      select: { id: true },
    }))
  )
    throw new AppError(403, '僅能操作本店本人班別');
}
async function reviewAccess(tx: Prisma.TransactionClient, s: RequestScope) {
  await requireCapability(tx, s, 'manage:shifts');
  if (!(await policyOffice(tx, s))) throw new AppError(403, '請以本店受任主管帳密登入');
}
export async function checkoutRecoveryContext() {
  if (!durableCheckoutEnabled()) return {};
  const s = requireRequestScope();
  return withScopedTransaction(s, async (tx) => {
    const checkoutDraftWatermark = await draftWatermark(tx, s);
    try {
      await reviewAccess(tx, s);
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403)
        return { checkoutDraftWatermark, checkoutRecoveryVersion: 2, canReconcileCheckout: false };
      throw e;
    }
    return { checkoutDraftWatermark, checkoutRecoveryVersion: 2, canReconcileCheckout: true };
  });
}

export async function reserveIntent(b: Reservation) {
  enabled();
  validateIdentity(b);
  const s = requireRequestScope();
  const snapshot = readWatermark(s, b.draftWatermark);
  const answer = await withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    await ownShift(tx, s, b.shiftId);
    await lockBasket(tx, s, b);
    await lockCommand(tx, s, b.commandId);
    let row = await rowFor(tx, s, b.commandId);
    if (row) {
      owned(row, s);
      if (
        row.payloadHash !== b.payloadHash ||
        meta(row).shiftId !== b.shiftId ||
        meta(row).saleVersion !== b.payloadVersion
      ) {
        await recordConflict(tx, s, row, 'RESERVATION_MISMATCH', b.payloadHash);
        return conflict();
      }
      if (meta(row).status !== 'IDENTIFY' || !b.distinctFrom)
        return { ...(await describe(tx, s, row)), canSubmit: false };
    }
    const prior = await visibleOriginal(tx, s, b.commandId);
    if (prior) {
      row = await insert(
        tx,
        s,
        b,
        !prior.unattributed && prior.payloadHash === b.payloadHash ? 'SUCCEEDED' : 'CONFLICT',
      );
      return { ...(await describe(tx, s, row)), canSubmit: false };
    }

    // Matching contents suggest a candidate. Only the cashier can say whether two
    // separate command IDs refer to one customer. Include sales touched after this
    // draft's snapshot even when another terminal has already acknowledged them.
    const matches = await tx.$queryRaw<
      { commandId: string; touched: string; createdAt: Date; status: string }[]
    >`SELECT command_id AS "commandId",result->>'touched' AS touched,created_at AS "createdAt",result->>'status' AS status
      FROM checkout_commands WHERE tenant_id=${s.tenantId} AND store_id=${s.storeId} AND actor_id=${s.actorId}
      AND kind=${kind} AND command_id<>${b.commandId} AND payload_hash=${b.payloadHash} AND result->>'shiftId'=${b.shiftId}
      AND result->>'status' NOT IN ('LINKED','IDENTIFY') AND (result->>'status' IN ('PREPARED','UNKNOWN','CONFLICT','SUCCEEDED')
        OR NOT txid_visible_in_snapshot((result->>'touched')::bigint,${snapshot}::txid_snapshot))
      ORDER BY (result->>'touched')::bigint DESC,command_id`;
    const originalCommandId = matches[0]?.commandId;
    const matchSet = createHash('sha256').update(JSON.stringify(matches)).digest('hex');
    if (
      originalCommandId &&
      !(
        row &&
        b.distinctFrom === originalCommandId &&
        meta(row).originalCommandId === originalCommandId &&
        meta(row).matchSet === matchSet
      )
    ) {
      const choice = {
        originalCommandId,
        matchSet,
        possibleOriginals: matches.map((m) => ({
          commandId: m.commandId,
          createdAt: m.createdAt.toISOString(),
          status: m.status === 'ACKNOWLEDGED' ? 'SUCCEEDED' : m.status,
        })),
      };
      row = row
        ? await evidence(tx, s, row, { ...meta(row), ...choice }, 'IDENTIFICATION_REFRESHED')
        : await insert(tx, s, b, 'IDENTIFY', choice);
      return { ...(await describe(tx, s, row)), canSubmit: false };
    }
    const reservationToken = randomBytes(32).toString('hex');
    const reservationDigest = createHash('sha256').update(reservationToken).digest('hex');
    if (row) {
      const m = meta(row);
      if (!b.distinctFrom || m.originalCommandId !== b.distinctFrom) throw held();
      row = await evidence(tx, s, row, { ...m, status: 'PREPARED', reservationDigest }, 'DISTINCT_CUSTOMER_CONFIRMED');
    } else row = await insert(tx, s, b, 'PREPARED', { reservationDigest });
    return { ...(await describe(tx, s, row)), canSubmit: true, reservationToken };
  });
  if (answer instanceof AppError) throw answer;
  return answer;
}

export async function identifyOriginal(commandId: string, originalCommandId: string) {
  enabled();
  const s = requireRequestScope();
  return withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    await lockCommand(tx, s, commandId);
    const row = owned(await rowFor(tx, s, commandId), s),
      m = meta(row);
    if (
      !alias(row) ||
      (m.status === 'LINKED'
        ? m.originalCommandId !== originalCommandId
        : m.originalCommandId !== originalCommandId &&
          !m.possibleOriginals?.some((c) => c.commandId === originalCommandId))
    )
      throw held();
    const linked =
      m.status === 'LINKED'
        ? row
        : await evidence(tx, s, row, { ...m, originalCommandId, status: 'LINKED' }, 'ORIGINAL_IDENTIFIED');
    return describe(tx, s, linked);
  });
}

export async function listIntents(supervisor: boolean) {
  enabled();
  const s = requireRequestScope();
  return withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    if (supervisor) await reviewAccess(tx, s);
    const rows = await tx.checkoutCommand.findMany({
      where: {
        ...activeWhere(s),
        ...(supervisor
          ? {
              NOT: {
                OR: ['IDENTIFY', 'SUCCEEDED'].map((status) => ({ result: { path: ['status'], equals: status } })),
              },
            }
          : { actorId: s.actorId }),
      },
      orderBy: { createdAt: 'asc' },
    });
    return Promise.all(
      rows.map(async (row) => {
        const view = await describe(tx, s, row);
        if (!supervisor) return view;
        const sale = await original(tx, s, row.commandId, row.actorId!, true);
        const originalOrder = sale?.orderId
          ? await tx.order.findFirst({
              where: { id: sale.orderId, tenantId: s.tenantId, storeId: s.storeId },
              select: {
                id: true,
                orderNumber: true,
                payments: {
                  where: { tenantId: s.tenantId, storeId: s.storeId },
                  select: { method: true, amount: true },
                },
              },
            })
          : null;
        return { ...view, originalOrder };
      }),
    );
  });
}
export async function getIntent(commandId: string) {
  enabled();
  const s = requireRequestScope();
  return withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    return describe(tx, s, owned(await rowFor(tx, s, commandId), s));
  });
}
export async function reportIntent(b: Identity, reason: 'UNKNOWN' | 'CONFLICT') {
  enabled();
  validateIdentity(b);
  const s = requireRequestScope();
  return withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    await ownShift(tx, s, b.shiftId);
    await lockBasket(tx, s, b);
    await lockCommand(tx, s, b.commandId);
    let row = await rowFor(tx, s, b.commandId);
    const prior = await visibleOriginal(tx, s, b.commandId);
    const status =
      reason === 'CONFLICT' || (prior && (prior.unattributed || prior.payloadHash !== b.payloadHash))
        ? 'CONFLICT'
        : prior
          ? 'SUCCEEDED'
          : 'UNKNOWN';
    if (!row) row = await insert(tx, s, b, status);
    else {
      owned(row, s);
      const m = meta(row);
      if (alias(row)) return describe(tx, s, row);
      const next =
        row.payloadHash !== b.payloadHash || m.saleVersion !== b.payloadVersion || m.shiftId !== b.shiftId
          ? 'CONFLICT'
          : status;
      if (next === 'CONFLICT') row = await recordConflict(tx, s, row, reason, b.payloadHash);
      else if (!['ACKNOWLEDGED', 'RECONCILED', 'CONFLICT'].includes(m.status) && m.status !== next)
        row = await evidence(tx, s, row, { ...m, status: next }, reason);
    }
    return describe(tx, s, row);
  });
}

export async function acknowledge(commandId: string, payloadHash: string) {
  enabled();
  const s = requireRequestScope();
  await withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    await lockCommand(tx, s, commandId);
    const row = owned(await rowFor(tx, s, commandId), s),
      m = meta(row);
    const sourceHash =
      m.decision === 'ORIGINAL_VERIFIED'
        ? (await original(tx, s, commandId, s.actorId, true))?.payloadHash
        : row.payloadHash;
    if (
      sourceHash !== payloadHash ||
      (!['SUCCEEDED', 'ACKNOWLEDGED'].includes(m.status) && m.decision !== 'ORIGINAL_VERIFIED')
    )
      throw held();
    if (m.status === 'SUCCEEDED') await evidence(tx, s, row, { ...m, status: 'ACKNOWLEDGED' });
  });
  return { commandId, checkoutDraftWatermark: await withScopedTransaction(s, (tx) => draftWatermark(tx, s)) };
}
export async function reconcile(commandId: string, d: Decision) {
  enabled();
  const s = requireRequestScope();
  return withScopedTransaction(s, async (tx) => {
    await lockCommand(tx, s, commandId);
    // The owner appointment utility takes this same key exclusively. Recheck live
    // privileges after waiting so a revoked supervisor cannot complete a queued review.
    await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock_shared(hashtextextended(${'policy:' + s.tenantId + ':' + s.storeId},0))`;
    await requireCapability(tx, s, 'manage:pos');
    await reviewAccess(tx, s);
    const row = await rowFor(tx, s, commandId);
    if (!row) throw new AppError(404, '查無本店交易紀錄');
    const m = meta(row);
    if (m.status === 'RECONCILED' && m.decision === d.decision) return describe(tx, s, row);
    if (!['PREPARED', 'UNKNOWN', 'CONFLICT', 'SUCCEEDED'].includes(m.status)) throw held();
    const posted = await original(tx, s, commandId, row.actorId!, true);
    if (Boolean(posted) !== (d.decision === 'ORIGINAL_VERIFIED'))
      throw new AppError(409, '核對結果與伺服器原單紀錄不符');
    return describe(tx, s, await evidence(tx, s, row, { ...m, status: 'RECONCILED', decision: d.decision }, d.note));
  });
}

// Spend the reservation before any posting attempt. Process loss between these
// transactions leaves a discoverable UNKNOWN, including when the client lost storage.
export async function beginPosting(b: Identity, reservation: string | undefined) {
  const s = requireRequestScope();
  const answer = await withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    await lockBasket(tx, s, b);
    await lockCommand(tx, s, b.commandId);
    const row = await rowFor(tx, s, b.commandId);
    if (row) owned(row, s);
    const prior = await visibleOriginal(tx, s, b.commandId);
    if (
      row &&
      (row.payloadHash !== b.payloadHash ||
        meta(row).shiftId !== b.shiftId ||
        meta(row).saleVersion !== b.payloadVersion)
    ) {
      await recordConflict(tx, s, row, 'POST_MISMATCH', b.payloadHash);
      return conflict();
    }
    if (
      prior &&
      (prior.payloadHash !== b.payloadHash ||
        (prior.unattributed && (!row || meta(row).decision !== 'ORIGINAL_VERIFIED')))
    ) {
      if (!row) {
        await ownShift(tx, s, b.shiftId);
        await insert(tx, s, b, 'CONFLICT');
      }
      return conflict();
    }
    if (
      row &&
      (alias(row) ||
        meta(row).status === 'CONFLICT' ||
        (meta(row).status === 'RECONCILED' && meta(row).decision !== 'ORIGINAL_VERIFIED'))
    )
      return held();
    if (prior) {
      if ((prior.payloadVersion ?? 1) !== b.payloadVersion) throw conflict();
      await confirmPostedSale(tx, prior.result, {
        tenantId: s.tenantId, storeId: s.storeId, orderId: prior.orderId, payloadHash: prior.payloadHash,
        packageCommand: b.payloadVersion === 2 ? { scope: s, commandId: b.commandId, fresh: false } : undefined,
      }, b.payload);
      await requireCapability(tx, s, 'manage:pos');
      return { receipt: prior.result as Prisma.JsonObject };
    }
    if (!row) {
      await ownShift(tx, s, b.shiftId);
      const same = await tx.checkoutCommand.findMany({
        where: {
          kind,
          tenantId: s.tenantId,
          storeId: s.storeId,
          actorId: s.actorId,
          payloadHash: b.payloadHash,
          AND: { result: { path: ['shiftId'], equals: b.shiftId } },
          NOT: { OR: ['IDENTIFY', 'LINKED'].map((status) => ({ result: { path: ['status'], equals: status } })) },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
      if (same.length)
        await insert(tx, s, b, 'IDENTIFY', {
          originalCommandId: same[0].commandId,
          possibleOriginals: same.map((c) => ({
            commandId: c.commandId,
            createdAt: c.createdAt.toISOString(),
            status: meta(c).status === 'ACKNOWLEDGED' ? 'SUCCEEDED' : meta(c).status,
          })),
        });
      else await insert(tx, s, b, 'UNKNOWN');
      return reloadRequired();
    }
    const pending = meta(row);
    if (pending.status !== 'PREPARED') return held();
    if (
      !reservation ||
      !digest.safeParse(reservation).success ||
      !pending.reservationDigest ||
      !timingSafeEqual(createHash('sha256').update(reservation).digest(), Buffer.from(pending.reservationDigest, 'hex'))
    )
      return reloadRequired();
    const spent = { ...pending };
    delete spent.reservationDigest;
    await evidence(tx, s, row, { ...spent, status: 'UNKNOWN' });
    return {};
  });
  if (answer instanceof AppError) throw answer;
  return answer;
}

// The command claim, sale effects and journal completion share a transaction.
// A manager can resolve the gap before this lock is acquired, never mid-post.
export async function postingJournal(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
  s: RequestScope,
  commandId: string,
) {
  await lock(tx, JSON.stringify([kind, s.tenantId, commandId]));
  const [record] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM checkout_commands WHERE tenant_id=${s.tenantId}
    AND store_id=${s.storeId} AND actor_id=${s.actorId} AND kind=${kind} AND command_id=${commandId}
    AND result->>'status'='UNKNOWN' FOR UPDATE`;
  if (!record) throw held();
  return async () => {
    const count =
      await tx.$executeRaw`UPDATE checkout_commands SET result=result||jsonb_build_object('status','SUCCEEDED','touched',txid_current()::text)
      WHERE id=${record.id} AND tenant_id=${s.tenantId} AND store_id=${s.storeId} AND actor_id=${s.actorId}`;
    if (count !== 1) throw held();
  };
}

const rejectedCodes = new Set([
  'SHIFT_CROSSED_MIDNIGHT',
  'SHIFT_NOT_OPEN',
  'DAY_ALREADY_CLOSED',
  'INVALID_EXACT_AMOUNT',
  'REFUND_SPLIT_TENDER_UNSUPPORTED',
  'PACKAGE_REVISION_UNAVAILABLE',
  'PACKAGE_QUANTITY_MISMATCH',
]);
export async function recordPostingRejection(s: RequestScope, commandId: string, error: unknown) {
  if (!(error instanceof AppError) || !rejectedCodes.has(error.errorCode)) return;
  await withScopedTransaction(s, async (tx) => {
    await lockCommand(tx, s, commandId);
    const row = owned(await rowFor(tx, s, commandId), s);
    if (meta(row).status === 'UNKNOWN' && !(await original(tx, s, commandId, s.actorId)))
      await evidence(tx, s, row, { ...meta(row), status: 'RECONCILED', decision: 'POST_REJECTED' }, error.errorCode);
  });
}

export async function legacyIntentResult(commandId: string, version: 1 | 2) {
  const s = requireRequestScope();
  return withScopedTransaction(s, async (tx) => {
    await requireCapability(tx, s, 'manage:pos');
    const row = await rowFor(tx, s, commandId);
    if (row && (row.actorId !== s.actorId || meta(row).saleVersion !== version))
      return { commandId, status: 'UNKNOWN' };
    if (
      row &&
      (meta(row).status === 'CONFLICT' ||
        (meta(row).status === 'RECONCILED' && meta(row).decision !== 'ORIGINAL_VERIFIED'))
    )
      return { commandId, status: 'CONFLICT' };
    const sale = await original(tx, s, commandId, s.actorId, !!row && meta(row).decision === 'ORIGINAL_VERIFIED');
    await requireCapability(tx, s, 'manage:pos');
    return sale && (sale.payloadVersion ?? 1) === version
      ? { commandId, status: 'SUCCEEDED', payloadHash: sale.payloadHash, result: sale.result }
      : { commandId, status: 'UNKNOWN' };
  });
}
