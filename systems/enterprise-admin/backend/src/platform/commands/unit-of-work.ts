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

interface CommandOptions {
  scope: CommandScope;
  kind: string;
  capability: Capabilities;
  commandId: string;
  expectedRevision: number;
  payloadVersion: 2;
  resultVersion: 2;
  payload: Prisma.InputJsonObject;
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
  post: (tx: CommandTransaction) => Promise<R>,
) {
  const { scope, commandId, capability, expectedRevision, payloadVersion, resultVersion } = options;
  try {
    parseCommandId(commandId);
    parseRevision(expectedRevision);
    if (expectedRevision > 2147483647) throw new Error();
  } catch { throw new AppError(400, 'Invalid command ID or revision'); }
  if (payloadVersion !== 2 || resultVersion !== 2) throw new AppError(400, 'Unsupported command version');
  const identity = scopedCommandIdentity(options);
  return runCommandTransaction(() => withScopedTransaction(scope, async tx => {
    await authorize(tx, scope, capability);
    const result = await claimAndPost(tx, identity, async () => ({ result: await post(tx) }));
    return { commandId, status: 'SUCCEEDED' as const, payloadHash: identity.payloadHash, resultVersion, result: result as R };
  }), isConfirmedTransactionAbort);
}

export async function readScopedCommand(scope: CommandScope, kind: string, commandId: string, capability: Capabilities) {
  parseCommandId(commandId);
  return withScopedTransaction(scope, async tx => {
    await authorize(tx, scope, capability);
    const { tenantId, storeId, actorId } = scope;
    const row = await tx.checkoutCommand.findFirst({ where: { tenantId, storeId, actorId, kind, commandId } });
    if (row?.status !== 'SUCCEEDED' || row.payloadVersion !== 2 || row.resultVersion !== 2 || !row.result) {
      return { commandId, status: 'UNKNOWN' as const };
    }
    return { commandId, status: 'SUCCEEDED' as const, payloadHash: row.payloadHash, resultVersion: 2 as const, result: row.result };
  });
}
