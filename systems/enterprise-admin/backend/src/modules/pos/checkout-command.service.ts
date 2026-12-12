import { createHash } from 'node:crypto';
import { runCommandTransaction, isConfirmedTransactionAbort } from '../../platform/commands/command-executor';
import { claimAndPost } from '../../platform/commands/result-repository';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { requireCapability } from '../../platform/access/capabilities';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { fulfillCapabilities } from '../inventory/public';
import { scaledInteger } from '../../kernel/common/exact-decimal.generated';
import { reservedReceipt } from './reserved-checkout.generated';
import { checkoutSchema, packageCheckoutSchema, reservedCheckoutSchema, type CheckoutDto } from './pos.schema';

export const CHECKOUT_COMMAND_KIND = 'POS_CHECKOUT';

// An explicit allowlist keeps credentials and transport metadata out of the hash.
// Line/payment order is significant; defaults match HTTP validation and direct calls.
export function checkoutPayloadHash(dto: CheckoutDto): string {
  const businessPayload = {
    version: dto.payloadVersion ?? 1,
    ...(dto.payloadVersion === 3 ? { reservationId: dto.reservationId?.toLowerCase(),
      expectedRevision: dto.expectedRevision, expectedAmount: dto.expectedAmount } : {}),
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
  static async execute<T extends { id: string }>(input: CheckoutDto, post: (tx: CheckoutTransaction, dto: CheckoutDto) => Promise<T>): Promise<JsonResult<T>> {
    const tenant = tenantPersistence();
    const schema = input.payloadVersion === 3 ? reservedCheckoutSchema
      : input.payloadVersion === 2 ? packageCheckoutSchema : checkoutSchema;
    const parsed = schema.body.safeParse(input);
    if (!parsed.success) throw new AppError(400, 'Invalid checkout command', 'VALIDATION_FAILED');
    const dto: CheckoutDto = parsed.data;
    const payloadHash = checkoutPayloadHash(dto);
    const key = tenant.where({ kind: CHECKOUT_COMMAND_KIND, commandId: dto.commandId });

    const scope = dto.payloadVersion === 2 || dto.payloadVersion === 3 ? requireRequestScope() : undefined;
    const attempt = () => prisma.$transaction(async tx => {
      if (scope) await requireCapability(tx, scope, 'manage:pos');
      if (scope && dto.payloadVersion === 3) {
        for (const name of fulfillCapabilities) await requireCapability(tx, scope, name);
      }
      const version = scope ? { storeId: scope.storeId, actorId: scope.actorId, payloadVersion: dto.payloadVersion,
        resultVersion: 1, expectedRevision: dto.expectedRevision ?? 0 } : {};
      const result = await claimAndPost(tx, { ...key, ...version, payloadHash }, async () => {
        const order = await post(tx, dto);
        return { result: JSON.parse(JSON.stringify(order)) as Prisma.InputJsonObject, orderId: order.id };
      });
      if (scope && dto.payloadVersion === 3) {
        // A competing claim may have waited until after a role change. Check both
        // replay and new receipts on the caller's connection before it commits.
        for (const name of ['manage:pos', ...fulfillCapabilities]) await requireCapability(tx, scope, name);
        const receipt = reservedReceipt.safeParse(result);
        if (!receipt.success || receipt.data.tenantId !== scope.tenantId || receipt.data.salesStaffId !== scope.actorId
          || receipt.data.customerId !== dto.customerId || receipt.data.shiftId !== dto.shiftId
          || receipt.data.paymentMethod !== dto.paymentMethod || scaledInteger(receipt.data.totalAmount, 4) !== scaledInteger(dto.expectedAmount!, 4)
          || receipt.data.reservation.reservationId !== dto.reservationId || receipt.data.reservation.commandId !== dto.commandId
          || receipt.data.reservation.revision !== dto.expectedRevision! + 1
          || receipt.data.items[0].productId !== dto.cartItems[0].productId || receipt.data.items[0].quantity !== dto.cartItems[0].quantity) {
          throw new AppError(500, '交付結果待查回', 'COMMAND_UNKNOWN');
        }
      }
      return result as JsonResult<T>;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    return runCommandTransaction(attempt, isConfirmedTransactionAbort);
  }

  static async getPackageResult(commandId: string) {
    return this.getVersionedResult(commandId, 2);
  }

  static async getVersionedResult(commandId: string, payloadVersion: 2 | 3) {
    const scope = requireRequestScope();
    return withScopedTransaction(scope, async tx => {
      await requireCapability(tx, scope, 'manage:pos');
      if (payloadVersion === 3) {
        for (const name of fulfillCapabilities) await requireCapability(tx, scope, name);
      }
      const row = await tx.checkoutCommand.findFirst({where:{...scope, kind:CHECKOUT_COMMAND_KIND,
        commandId, payloadVersion, resultVersion:1, status:'SUCCEEDED'},select:{payloadHash:true,result:true}});
      return row ? {commandId,status:'SUCCEEDED',...row} : {commandId,status:'UNKNOWN'};
    });
  }

  static async getResult(commandId: string) {
    const tenant = tenantPersistence();
    const command = await prisma.checkoutCommand.findFirst({
      where: tenant.where({ kind: CHECKOUT_COMMAND_KIND, commandId: commandId.toLowerCase(), payloadVersion: null }),
    });
    if (!command || command.status !== 'SUCCEEDED') return { commandId, status: 'UNKNOWN' as const };
    return { commandId: command.commandId, status: 'SUCCEEDED' as const, payloadHash: command.payloadHash, result: command.result };
  }
}
