import { checkoutPayloadHash } from './checkout-payload-hash';
import { runCommandTransaction, isConfirmedTransactionAbort } from '../../platform/commands/command-executor';
import { claimAndPost } from '../../platform/commands/result-repository';
import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { tenantPersistence } from '../../lib/tenant-persistence';
import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { requireCapability } from '../../platform/access/capabilities';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { checkoutSchema, packageCheckoutSchema, type CheckoutDto } from './pos.schema';

import { beginPosting, durableCheckoutEnabled, legacyIntentResult, postingJournal, recordPostingRejection } from './checkout-intent.service';

export { checkoutPayloadHash };
export const CHECKOUT_COMMAND_KIND = 'POS_CHECKOUT';

type JsonResult<T> = T extends Date | Prisma.Decimal ? string
  : T extends (infer U)[] ? JsonResult<U>[]
  : T extends object ? { [K in keyof T]: JsonResult<T[K]> } : T;

type CheckoutTransaction = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

export class CheckoutCommandService {
  // post must use only the supplied tx: no provider transfers, printing or notifications.
  static async execute<T extends { id: string }>(input: CheckoutDto, post: (tx: CheckoutTransaction, dto: CheckoutDto) => Promise<T>, reservation?: string): Promise<JsonResult<T>> {
    const tenant = tenantPersistence();
    const parsed = (input.payloadVersion === 2 ? packageCheckoutSchema : checkoutSchema).body.safeParse(input);
    if (!parsed.success) throw new AppError(400, 'Invalid checkout command', 'VALIDATION_FAILED');
    const dto = parsed.data;
    const payloadHash = checkoutPayloadHash(dto);
    const key = tenant.where({ kind: CHECKOUT_COMMAND_KIND, commandId: dto.commandId });

    const durableScope = durableCheckoutEnabled() ? requireRequestScope() : undefined;
    if (durableScope) {
      const started = await beginPosting({
        commandId: dto.commandId, payloadHash, shiftId: dto.shiftId, payloadVersion: dto.payloadVersion ?? 1, payload: dto,
      }, reservation);
      if (started.receipt) return started.receipt as JsonResult<T>;
    }
    const scope = dto.payloadVersion === 2 ? requireRequestScope() : undefined;
    const attempt = () => prisma.$transaction(async tx => {
      const finish = durableScope ? await postingJournal(tx, durableScope, dto.commandId) : undefined;
      const authorizedScope = scope ?? durableScope;
      if (authorizedScope) await requireCapability(tx, authorizedScope, 'manage:pos');
      const version = authorizedScope ? {
        storeId: authorizedScope.storeId, actorId: authorizedScope.actorId,
        payloadVersion: dto.payloadVersion ?? 1, resultVersion: 1, expectedRevision: 0,
      } : {};
      const result = await claimAndPost(tx, { ...key, ...version, payloadHash }, async () => {
        const order = await post(tx, dto);
        return { result: JSON.parse(JSON.stringify(order)) as Prisma.InputJsonObject, orderId: order.id };
      }, Boolean(durableScope));
      await finish?.();
      return result as JsonResult<T>;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    try {
      return await runCommandTransaction(attempt, isConfirmedTransactionAbort);
    } catch (error) {
      if (durableScope) await recordPostingRejection(durableScope, dto.commandId, error);
      throw error;
    }
  }

  static async getPackageResult(commandId: string) {
    if (durableCheckoutEnabled()) return legacyIntentResult(commandId, 2);
    const scope = requireRequestScope();
    return withScopedTransaction(scope, async tx => {
      await requireCapability(tx, scope, 'manage:pos');
      const row = await tx.checkoutCommand.findFirst({where:{...scope, kind:CHECKOUT_COMMAND_KIND,
        commandId, payloadVersion:2, resultVersion:1, status:'SUCCEEDED'},select:{payloadHash:true,result:true}});
      return row ? {commandId,status:'SUCCEEDED',...row} : {commandId,status:'UNKNOWN'};
    });
  }

  static async getResult(commandId: string) {
    if (durableCheckoutEnabled()) return legacyIntentResult(commandId, 1);
    const tenant = tenantPersistence();
    const command = await prisma.checkoutCommand.findFirst({
      where: tenant.where({ kind: CHECKOUT_COMMAND_KIND, commandId: commandId.toLowerCase(), payloadVersion: null }),
    });
    if (!command || command.status !== 'SUCCEEDED') return { commandId, status: 'UNKNOWN' as const };
    return { commandId: command.commandId, status: 'SUCCEEDED' as const, payloadHash: command.payloadHash, result: command.result };
  }
}
