import { checkoutPayloadHash } from './checkout-payload-hash';
import { isDeepStrictEqual } from 'node:util';
import { runCommandTransaction, isConfirmedTransactionAbort } from '../../platform/commands/command-executor';
import { claimAndPost } from '../../platform/commands/result-repository';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { tenantContext } from '../../lib/tenant.context';
import { confirmPostedSale } from './stored-sale';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { requireCapability } from '../../platform/access/capabilities';
import { fulfillCapabilities, matchesDeliveryEvent } from '../inventory/public';
import { reservedReceipt } from './reserved-checkout.generated';
import { checkoutSchema, packageCheckoutSchema, reservedCheckoutSchema, type CheckoutDto } from './pos.schema';

import { guardDeliveryCommand, beginPosting, durableCheckoutEnabled, legacyIntentResult, postingJournal, recordPostingRejection } from './checkout-intent.service';

export { checkoutPayloadHash };
export const CHECKOUT_COMMAND_KIND = 'POS_CHECKOUT';

type JsonResult<T> = T extends Date | Prisma.Decimal ? string
  : T extends (infer U)[] ? JsonResult<U>[]
  : T extends object ? { [K in keyof T]: JsonResult<T[K]> } : T;

type CheckoutTransaction = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

type ReservedCommandRow = {
  orderId: string | null; expectedRevision: number | null; payloadHash: string; result: Prisma.JsonValue | null;
};

// V3 has exactly one line, a single payment and no overrides. Reconstruct only
// its original normalized command. Never reconstruct a v1/v2 hash from a result.
export function storedReservationSale(row: ReservedCommandRow, scope: ReturnType<typeof requireRequestScope>, commandId: string) {
  const parsed = reservedReceipt.safeParse(row.result);
  if (!parsed.success || row.expectedRevision === null) return null;
  const { data } = parsed;
  const { reservation, items: [item] } = data;
  if (data.id !== row.orderId || data.tenantId !== scope.tenantId || data.salesStaffId !== scope.actorId ||
    reservation.commandId !== commandId || reservation.revision !== row.expectedRevision + 1) return null;
  const input = reservedCheckoutSchema.body.safeParse({
    commandId, payloadVersion: 3, reservationId: reservation.reservationId, expectedRevision: row.expectedRevision,
    shiftId: data.shiftId, customerId: data.customerId, expectedAmount: data.totalAmount, paymentMethod: data.paymentMethod,
    cartItems: [{ productId: item.productId, quantity: item.quantity }],
  });
  return input.success && checkoutPayloadHash(input.data) === row.payloadHash ? data : null;
}
const deliverySelect = { payloadHash: true, orderId: true, expectedRevision: true, result: true } as const;

// A V3 receipt links both an original sale and a delivery event. Neither
// link can be inferred from the current reservation balance or today's price.
async function readDelivery(tx: CheckoutTransaction, scope: ReturnType<typeof requireRequestScope>,
  commandId: string, input?: CheckoutDto) {
  const row = await tx.checkoutCommand.findFirst({
    where: { ...scope, kind: CHECKOUT_COMMAND_KIND, commandId, payloadVersion: 3, resultVersion: 1, status: 'SUCCEEDED' },
    select: deliverySelect,
  });
  if (!row) return null;
  const receipt = storedReservationSale(row, scope, commandId);
  if (!receipt || !await matchesDeliveryEvent(tx, scope, receipt.reservation)) {
    throw new AppError(500, '交付結果待查回', 'COMMAND_UNKNOWN');
  }
  const { reservation: _delivery, ...sale } = receipt;
  await confirmPostedSale(tx, sale, { ...scope, orderId: row.orderId, payloadHash: row.payloadHash }, input);
  return { payloadHash: row.payloadHash, result: receipt };
}

export class CheckoutCommandService {
  // post must use only the supplied tx: no provider transfers, printing or notifications.
  static async execute<T extends { id: string }>(input: CheckoutDto,
    post: (tx: CheckoutTransaction, dto: CheckoutDto, beforeCommit: (check: () => void) => void) => Promise<T>,
    intentReservation?: string,
  ): Promise<JsonResult<T>> {
    const tenant = tenantPersistence();
    const schema = input.payloadVersion === 3 ? reservedCheckoutSchema
      : input.payloadVersion === 2 ? packageCheckoutSchema : checkoutSchema;
    const parsed = schema.body.safeParse(input);
    if (!parsed.success) throw new AppError(400, 'Invalid checkout command', 'VALIDATION_FAILED');
    const dto: CheckoutDto = parsed.data;
    const payloadHash = checkoutPayloadHash(dto);
    const key = tenant.where({ kind: CHECKOUT_COMMAND_KIND, commandId: dto.commandId });

    // A v3 stock allocation is not a v1/v2 cashier intent. Its original
    // command, reservation revision and delivery proof are the recovery key.
    const durableScope = durableCheckoutEnabled() && dto.payloadVersion !== 3 ? requireRequestScope() : undefined;
    if (dto.payloadVersion === 3 && intentReservation !== undefined) {
      throw new AppError(409, '保留交付不接受普通結帳的付款憑據', 'COMMAND_PAYLOAD_CONFLICT');
    }
    if (durableScope && dto.payloadVersion !== 3) {
      const started = await beginPosting({
        commandId: dto.commandId, payloadHash, shiftId: dto.shiftId, payloadVersion: dto.payloadVersion ?? 1, payload: dto,
      }, intentReservation);
      if (started.receipt) return started.receipt as JsonResult<T>;
    }
    const versioned = dto.payloadVersion === 2 || dto.payloadVersion === 3;
    const scope = durableScope ?? (versioned || tenantContext.getStore()?.actorId ? requireRequestScope() : undefined);
    const attempt = () => prisma.$transaction(async tx => {
      const finish = durableScope ? await postingJournal(tx, durableScope, dto.commandId) : undefined;
      if (dto.payloadVersion === 3 && scope && durableCheckoutEnabled()) {
        await guardDeliveryCommand(tx, scope, dto.commandId);
      }
      const authorize = async () => {
        if (!scope) return;
        await requireCapability(tx, scope, 'manage:pos');
        if (dto.payloadVersion === 3) {
          for (const name of fulfillCapabilities) await requireCapability(tx, scope, name);
        }
      };
      await authorize();
      const version = (versioned || durableScope) && scope ? {
        storeId: scope.storeId, actorId: scope.actorId, payloadVersion: dto.payloadVersion ?? 1,
        resultVersion: 1, expectedRevision: dto.expectedRevision ?? 0,
        ...(dto.payloadVersion === 2 ? { packageProofVersion: 1 } : {}),
      } : {};
      // This closure belongs to one transaction attempt. An aborted attempt
      // cannot revalidate the day of a saved receipt on a later retry.
      const checks: (() => void)[] = [];
      let fresh = false;
      const result = await claimAndPost(tx, { ...key, ...version, payloadHash }, async () => {
        const order = await post(tx, dto, check => { checks.push(check); });
        fresh = true;
        return { result: JSON.parse(JSON.stringify(order)) as Prisma.InputJsonObject, orderId: order.id };
      }, authorize, dto.payloadVersion === 3 ? undefined : (receipt, orderId) => confirmPostedSale(tx, receipt, {
        orderId, tenantId: tenant.tenantId, storeId: scope && (durableScope || dto.payloadVersion === 2) ? scope.storeId : tenant.tenantId, payloadHash,
        packageCommand: dto.payloadVersion === 2 && scope ? { scope, commandId: dto.commandId, fresh } : undefined,
      }, dto), undefined, Boolean(durableScope));
      if (scope && dto.payloadVersion === 3) {
        const saved = await readDelivery(tx, scope, dto.commandId, dto);
        if (!saved || saved.payloadHash !== payloadHash || !isDeepStrictEqual(result, saved.result)) {
          throw new AppError(500, '交付結果待查回', 'COMMAND_UNKNOWN');
        }
      }
      await finish?.();
      // The product, number and shift writes can also wait for locks.
      await authorize();
      for (const check of checks) check();
      return result as JsonResult<T>;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    try {
      return await runCommandTransaction(attempt, isConfirmedTransactionAbort);
    } catch (error) {
      if (durableScope) await recordPostingRejection(durableScope, dto.commandId, error);
      throw error;
    }
  }

  static async getVersionedResult(key: string, payloadVersion: 2 | 3) {
    const commandId = key.toLowerCase();
    if (payloadVersion === 2) return this.getPackageResult(commandId);
    const scope = requireRequestScope();
    return prisma.$transaction(async tx => {
      const authorize = async () => {
        for (const name of ['manage:pos', ...fulfillCapabilities]) await requireCapability(tx, scope, name);
      };
      await authorize();
      const saved = await readDelivery(tx, scope, commandId);
      await authorize();
      return saved ? { commandId, status: 'SUCCEEDED' as const, ...saved } : { commandId, status: 'UNKNOWN' as const };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  static getPackageResult(commandId: string) {
    return this.readSale(commandId.toLowerCase(), 2);
  }

  static getResult(commandId: string) {
    return this.readSale(commandId.toLowerCase(), 1);
  }

  private static readSale(commandId: string, requestVersion: 1 | 2) {
    if (durableCheckoutEnabled()) return legacyIntentResult(commandId, requestVersion);
    const { tenantId } = tenantPersistence();
    const scope = requestVersion === 2 || tenantContext.getStore()?.actorId ? requireRequestScope() : undefined;
    const identity = requestVersion === 2 && scope ? {
      ...scope, payloadVersion: 2, resultVersion: 1, expectedRevision: 0,
    } : {
      tenantId, storeId: tenantId, actorId: null, payloadVersion: null, resultVersion: null, expectedRevision: null,
    };
    return prisma.$transaction(async tx => {
      if (scope) await requireCapability(tx, scope, 'manage:pos');
      const row = await tx.checkoutCommand.findFirst({
        where: { ...identity, commandId, kind: CHECKOUT_COMMAND_KIND, status: 'SUCCEEDED' },
        select: { orderId: true, payloadHash: true, result: true },
      });
      if (row) await confirmPostedSale(tx, row.result, {
        orderId: row.orderId, tenantId, storeId: identity.storeId, payloadHash: row.payloadHash,
        packageCommand: requestVersion === 2 && scope ? { scope, commandId, fresh: false } : undefined,
      });
      if (scope) await requireCapability(tx, scope, 'manage:pos');
      if (!row) return { commandId, status: 'UNKNOWN' as const };
      return { commandId, status: 'SUCCEEDED' as const, payloadHash: row.payloadHash, result: row.result };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}
