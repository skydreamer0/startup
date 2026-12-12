import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { parseCommandId, parseRevision } from '../../kernel/common/command-metadata.generated';
import { withScopedTransaction } from '../access/scoped-db';
import { requireCapability } from '../access/capabilities';
import type { requireRequestScope } from '../access/request-context';
import { runCommandTransaction, isConfirmedTransactionAbort } from './command-executor';
import { claimAndPost } from './result-repository';

export type CommandTransaction = Prisma.TransactionClient;
export type CommandScope = ReturnType<typeof requireRequestScope>;

type Capabilities = string | readonly string[];
type ReceiptAuthority = (tx: CommandTransaction, scope: CommandScope) => Promise<void>;
// A domain may check the original posted facts before releasing the receipt.
// This is a read on the caller's transaction, never a second posting attempt.
export type CommandResultAssertion = (tx: CommandTransaction, scope: CommandScope, result: unknown,
  orderId: string | null, origin?: Readonly<{
    commandId: string; payloadHash: string; expectedRevision: number | null;
  }>) => Promise<void>;

interface CommandOptions {
  scope: CommandScope;
  kind: string;
  capability: Capabilities;
  commandId: string;
  expectedRevision: number;
  payloadVersion: 2;
  resultVersion: 2;
  payload: Prisma.InputJsonObject;
  // Domain authorization applies to *both* posting and replay. It is not
  // caller data, part of identity, or an external side effect.
  assertReceiptAccess?: ReceiptAuthority;
  assertCommandResult?: CommandResultAssertion;
  checkConflict?: (tx: CommandTransaction, scope: CommandScope, payloadHash: string) => Promise<void>;
  // Optional link for a newly created order. Existing generic commands keep
  // their original JSON shape and do not acquire an order relation.
  orderLink?: (result: unknown) => string;
}

async function authorize(tx: CommandTransaction, scope: CommandScope, capability: Capabilities) {
  const required = typeof capability === 'string' ? [capability] : capability;
  if (!required.length) throw new AppError(403, 'Missing command permission');
  for (const name of required) await requireCapability(tx, scope, name);
}

// Only schema-validated JSON participates in the idempotency contract. Decimal,
// Date, undefined and non-finite numbers must be converted at the adapter.
function canonicalJson(value: Prisma.InputJsonValue | null): string {
  if (Array.isArray(value)) return '[' + value.map(v => canonicalJson(v)).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new AppError(400, 'Expected a JSON payload');
    return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}';
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return JSON.stringify(value);
  throw new AppError(400, 'Expected a JSON payload');
}

// The local report consumer verifies an existing delivery using the original
// actor and payload. Share the writer's canonical bytes without replaying it.
export function scopedCommandIdentity(options: Omit<CommandOptions, 'capability'>) {
  const { scope, kind, commandId, payloadVersion, resultVersion, expectedRevision, payload } = options;
  const { tenantId, storeId, actorId } = scope;
  const identity = { tenantId, storeId, actorId, kind, commandId, payloadVersion, resultVersion, expectedRevision };
  const payloadHash = createHash('sha256').update(canonicalJson({ ...identity, payload })).digest('hex');
  return { ...identity, payloadHash };
}

export async function executeScopedCommand<R extends Prisma.InputJsonObject>(
  options: CommandOptions,
  post: (tx: CommandTransaction, beforeCommit: (check: () => void) => void, payloadHash: string) => Promise<R>,
) {
  const { scope, commandId, capability, expectedRevision, payloadVersion, resultVersion, checkConflict } = options;
  try {
    parseCommandId(commandId);
    parseRevision(expectedRevision);
    if (expectedRevision > 2147483647) throw new Error();
  } catch { throw new AppError(400, 'Invalid command ID or revision'); }
  if (payloadVersion !== 2 || resultVersion !== 2) throw new AppError(400, 'Unsupported command version');
  const identity = scopedCommandIdentity(options);
  return runCommandTransaction(() => withScopedTransaction(scope, async tx => {
    await authorize(tx, scope, capability);
    const checks: (() => void)[] = [];
    let orderId: string | null = null;
    const result = await claimAndPost(tx, identity,
      async () => {
        const saved = await post(tx, check => { checks.push(check); }, identity.payloadHash);
        return { result: saved, orderId: options.orderLink?.(saved) };
      },
      async () => {
        await authorize(tx, scope, capability);
        await options.assertReceiptAccess?.(tx, scope);
      }, (saved, id) => {
        if (options.orderLink && options.orderLink(saved) !== id) {
          throw new AppError(503, 'Query the original command', 'COMMAND_UNKNOWN');
        }
        orderId = id;
      }, checkConflict && (() => checkConflict(tx, scope, identity.payloadHash)));
    await options.assertCommandResult?.(tx, scope, result, orderId, { commandId, payloadHash: identity.payloadHash, expectedRevision });
    // A duplicate key can wait behind the original commit. Never return the
    // receipt, or commit fresh effects, under a grant revoked during that wait.
    await authorize(tx, scope, capability);
    await options.assertReceiptAccess?.(tx, scope);
    for (const check of checks) check();
    return { commandId, status: 'SUCCEEDED' as const, payloadHash: identity.payloadHash, resultVersion, result: result as R };
  }), isConfirmedTransactionAbort);
}

export async function readScopedCommand(scope: CommandScope, kind: string, commandId: string,
  capability: Capabilities, assertReceiptAccess?: ReceiptAuthority,
  expectedLink?: { expectedRevision: number; orderLink: (result: unknown) => string },
  assertCommandResult?: CommandResultAssertion) {
  parseCommandId(commandId);
  return withScopedTransaction(scope, async tx => {
    await authorize(tx, scope, capability);
    const { tenantId, storeId, actorId } = scope;
    await assertReceiptAccess?.(tx, scope);
    const row = await tx.checkoutCommand.findFirst({ where: { tenantId, storeId, actorId, kind, commandId } });
    let verified = row?.status === 'SUCCEEDED' && row.payloadVersion === 2 && row.resultVersion === 2 && !!row.result;
    if (row && verified && expectedLink) {
      verified = row.expectedRevision === expectedLink.expectedRevision && expectedLink.orderLink(row.result) === row.orderId;
    }
    if (row && verified && assertCommandResult) {
      try {
        await assertCommandResult(tx, scope, row.result, row.orderId, {
          commandId, payloadHash: row.payloadHash, expectedRevision: row.expectedRevision,
        });
      } catch (error) {
        if (!(error instanceof AppError && error.statusCode === 503 && error.errorCode === 'COMMAND_UNKNOWN')) throw error;
        verified = false;
      }
    }
    await authorize(tx, scope, capability);
    await assertReceiptAccess?.(tx, scope);
    if (!row || !verified || !row.result) {
      return { commandId, status: 'UNKNOWN' as const };
    }
    return { commandId, status: 'SUCCEEDED' as const, payloadHash: row.payloadHash, resultVersion: 2 as const, result: row.result };
  });
}
