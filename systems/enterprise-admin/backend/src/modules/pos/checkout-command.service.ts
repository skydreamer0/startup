import { createHash } from 'node:crypto';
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
import { checkoutSchema, packageCheckoutSchema, type CheckoutDto } from './pos.schema';

export const CHECKOUT_COMMAND_KIND = 'POS_CHECKOUT';

// An explicit allowlist keeps credentials and transport metadata out of the hash.
// Line/payment order is significant; defaults match HTTP validation and direct calls.
export function checkoutPayloadHash(dto: CheckoutDto): string {
  const businessPayload = {
    version: dto.payloadVersion === 2 ? 2 : 1,
    shiftId: dto.shiftId.toLowerCase(),
    customerId: dto.customerId?.toLowerCase() ?? null,
    salesStaffId: dto.salesStaffId?.toLowerCase() ?? null,
    cartItems: dto.cartItems.map((item) => ({
      productId: item.productId.toLowerCase(), quantity: item.quantity, discountRate: item.discountRate ?? 0,
      ...(dto.payloadVersion === 2 ? {packageRevisionId:item.packageRevisionId?.toLowerCase() ?? null, packageCount:item.packageCount ?? null} : {}),
    })),
    paymentMethod: dto.paymentMethod,
    payments: dto.payments?.length ? dto.payments.map(({ method, amount }) => ({ method, amount })) : [],
    orderDiscountAmount: dto.orderDiscountAmount ?? 0,
    orderDiscountNote: dto.orderDiscountNote ?? '',
  };
  return createHash('sha256').update(JSON.stringify(businessPayload)).digest('hex');
}

type JsonResult<T> = T extends Date | Prisma.Decimal ? string
  : T extends (infer U)[] ? JsonResult<U>[]
  : T extends object ? { [K in keyof T]: JsonResult<T[K]> } : T;

type CheckoutTransaction = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

export class CheckoutCommandService {
  // post must use only the supplied tx: no provider transfers, printing or notifications.
  static async execute<T extends { id: string }>(input: CheckoutDto,
    post: (tx: CheckoutTransaction, dto: CheckoutDto, beforeCommit: (check: () => void) => void) => Promise<T>,
  ): Promise<JsonResult<T>> {
    const tenant = tenantPersistence();
    const parsed = (input.payloadVersion === 2 ? packageCheckoutSchema : checkoutSchema).body.safeParse(input);
    if (!parsed.success) throw new AppError(400, 'Invalid checkout command', 'VALIDATION_FAILED');
    const dto = parsed.data;
    const payloadHash = checkoutPayloadHash(dto);
    const key = tenant.where({ kind: CHECKOUT_COMMAND_KIND, commandId: dto.commandId });

    const scope = dto.payloadVersion === 2 || tenantContext.getStore()?.actorId ? requireRequestScope() : undefined;
    const attempt = () => prisma.$transaction(async tx => {
      const authorize = () => scope ? requireCapability(tx, scope, 'manage:pos') : Promise.resolve();
      await authorize();
      const version = dto.payloadVersion === 2 && scope ? {
        storeId: scope.storeId, actorId: scope.actorId, payloadVersion: 2, resultVersion: 1, expectedRevision: 0,
        packageProofVersion: 1,
      } : {};
      // This closure belongs to one transaction attempt. An aborted attempt
      // cannot revalidate the day of a saved receipt on a later retry.
      const checks: (() => void)[] = [];
      let fresh = false;
      const result = await claimAndPost(tx, { ...key, ...version, payloadHash }, async () => {
        const order = await post(tx, dto, check => { checks.push(check); });
        fresh = true;
        return { result: JSON.parse(JSON.stringify(order)) as Prisma.InputJsonObject, orderId: order.id };
      }, authorize, (receipt, orderId) => confirmPostedSale(tx, receipt, {
        orderId, tenantId: tenant.tenantId, storeId: dto.payloadVersion === 2 && scope ? scope.storeId : tenant.tenantId, payloadHash,
        packageCommand: dto.payloadVersion === 2 && scope ? { scope, commandId: dto.commandId, fresh } : undefined,
      }, dto));
      // The product, number and shift writes can also wait for locks.
      await authorize();
      for (const check of checks) check();
      return result as JsonResult<T>;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return runCommandTransaction(attempt, isConfirmedTransactionAbort);
  }

  static getPackageResult(commandId: string) {
    return this.readSale(commandId.toLowerCase(), 2);
  }

  static getResult(commandId: string) {
    return this.readSale(commandId.toLowerCase(), 1);
  }

  private static readSale(commandId: string, requestVersion: 1 | 2) {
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
