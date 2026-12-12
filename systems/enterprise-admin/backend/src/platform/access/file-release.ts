import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { tenantContext } from '../../lib/tenant.context';
import { assertDatabaseWriteOpen } from '../recovery/runtime-hold';
import { currentAccess } from './capabilities';
import { requireRequestScope, type RequestScope } from './request-context';
import { withScopedTransaction } from './scoped-db';

type Target = 'products.csv' | 'customers.csv' | 'orders.csv' | 'products.xlsx' | 'customers.xlsx'
  | 'orders.xlsx' | 'inventory.xlsx' | 'receipt-original.bin' | 'posted-margin.xlsx';
type Field = 'cost' | 'customers' | 'supplierContacts' | 'original';
type Reason = 'ENTRY' | 'PREPARATION' | 'DELIVERY';

export type FileRule = {
  target: Target;
  required: readonly [string, ...string[]];
  starter?: boolean;
  fields: (permissions: readonly string[]) => readonly Field[];
};

// Only fixed operation names and disclosure categories. No query, record ID,
// document digest, file name from the client, content or contact information.
async function record(tx: Prisma.TransactionClient, scope: RequestScope, target: Target,
    reason: Reason, allowed: boolean, fields: readonly Field[]) {
  await tx.auditLog.create({data: {
    tenantId: scope.tenantId, storeId: scope.storeId, userId: scope.actorId,
    action: allowed ? 'FILE_RELEASE_ALLOWED' : 'FILE_RELEASE_DENIED',
    resourceType: 'FileExport', resourceId: target, reason,
    newValue: JSON.stringify({version: 1, fields: allowed ? fields : []}),
  }});
}

async function denied(target: Target, reason: 'ENTRY' | 'PREPARATION') {
  const scope = requireRequestScope();
  await withScopedTransaction(scope, async tx => {
    await assertDatabaseWriteOpen(tx);
    await record(tx, scope, target, reason, false, []);
  });
}

// Pass only to authenticated permission/plan checks for a file endpoint.
export function fileDenied(target: Target) {
  return () => denied(target, 'ENTRY');
}

function forbidden() {
  return new AppError(403, '匯出權限已變更，請重新確認');
}

function permits(rule: FileRule, permissions: readonly string[], plan: string) {
  return rule.required.every(grant => permissions.includes(grant)) &&
    (!rule.starter || plan === 'starter' || plan === 'pro');
}

// Do not hold a DB connection over file I/O. Before returning bytes, compare
// every selected projection with a fresh consistent view of the same actor.
// ALLOWED attests the release decision only, never network receipt or printing.
export async function releaseFile<T>(rule: FileRule, prepare: (permissions: readonly string[]) => Promise<T>): Promise<T> {
  const scope = requireRequestScope();
  const request = tenantContext.getStore();
  const ceiling = request?.requestPermissions;
  if (!request || !ceiling || !permits(rule, ceiling, request.plan)) {
    await denied(rule.target, 'ENTRY');
    throw forbidden();
  }
  const fields = rule.fields(ceiling);
  let content: T;
  try {
    content = await prepare(ceiling);
  } catch (error) {
    if (error instanceof AppError && (error.statusCode === 403 || error.statusCode === 404)) {
      await denied(rule.target, 'PREPARATION');
    }
    throw error;
  }

  const allowed = await withScopedTransaction(scope, async tx => {
    await assertDatabaseWriteOpen(tx);
    let ok = false;
    try {
      const live = await currentAccess(tx, scope);
      const grants = live.permissions.filter(name => ceiling.includes(name));
      const available = rule.fields(grants);
      ok = permits(rule, grants, live.plan) && fields.every(field => available.includes(field));
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 403)) throw error;
    }
    await record(tx, scope, rule.target, 'DELIVERY', ok, fields);
    return ok;
  }, 'RepeatableRead');
  // The denial has to commit before the HTTP error is raised.
  if (!allowed) throw forbidden();
  return content;
}
