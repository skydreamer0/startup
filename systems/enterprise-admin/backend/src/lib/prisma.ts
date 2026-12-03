import { AsyncLocalStorage } from 'node:async_hooks';
import { applyDatabaseScope } from '../platform/access/database-settings';
import { requireRequestScope } from '../platform/access/request-context';
import { Prisma, PrismaClient } from '@prisma/client';
import { tenantContext } from './tenant.context';
import { isTenantScopedModel } from './tenant-scoped-models';

const globalForPrisma = globalThis as unknown as {
    prisma: PrismaClient | undefined;
};

type PrismaQueryArgs = {
    where?: Record<string, unknown>;
    data?: Record<string, unknown> | Array<Record<string, unknown>>;
    [key: string]: unknown;
};

export const basePrisma =
    globalForPrisma.prisma ??
    new PrismaClient({
        log: process.env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
    });

// Create an extended Prisma Client that auto-injects tenantId
const client = basePrisma.$extends({
    query: {
        $allModels: {
            async $allOperations({ model, operation, args, query }) {
                // If this model isn't multi-tenant, execute normally
                if (!isTenantScopedModel(model)) {
                    return query(args);
                }

                // Get current tenant context
                const context = tenantContext.getStore();

                // If no context exists (e.g., seeding, startup scripts), we must fail safe
                // UNLESS it's a known non-tenant operation. For now, enforce it.
                if (!context || !context.tenantId) {
                    throw new Error(`[Security] Missing tenant context for operation ${operation} on ${model}`);
                }

                const { tenantId } = context;

                // Auto-inject tenantId based on operation type
                const argsAny = args as PrismaQueryArgs;
                if (['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy'].includes(operation)) {
                    // Read operations: add to 'where'
                    argsAny.where = { ...argsAny.where, tenantId };
                } else if (['create', 'createMany'].includes(operation)) {
                    // Create operations: add to 'data'
                    if (Array.isArray(argsAny.data)) {
                        argsAny.data = argsAny.data.map((item) => ({ ...item, tenantId }));
                    } else {
                        argsAny.data = { ...argsAny.data, tenantId };
                    }
                } else if (['update', 'updateMany', 'upsert', 'delete', 'deleteMany'].includes(operation)) {
                    // Update/Delete operations: add to 'where'
                    argsAny.where = { ...argsAny.where, tenantId };
                }

                if (operation === 'upsert') {
                    argsAny.create = { ...(argsAny.create as object), tenantId };
                }
                if (['upsert', 'update', 'updateMany'].includes(operation)) {
                    const changes = (operation === 'upsert' ? argsAny.update : argsAny.data) as Record<string, unknown> | undefined;
                    if (changes && 'tenantId' in changes && changes.tenantId !== tenantId) {
                        throw new Error('Cannot move a record between tenants');
                    }
                }
                return query(argsAny);
            },
        },
    },
});

// Apply scope to both standalone queries and caller-owned transactions. The nested
// query extension must never take a second connection while the caller owns locks.
const insideTransaction = new AsyncLocalStorage<boolean>();
const scopedClient = client.$extends({ query: {
    async $allOperations({ args, query }) {
        if (insideTransaction.getStore() || !tenantContext.getStore()?.actorId) return query(args);
        const [, result] = await basePrisma.$transaction([
            applyDatabaseScope(basePrisma, requireRequestScope()), query(args),
        ]);
        return result;
    },
} });

type TransactionOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };
type ExtendedTx = Omit<typeof scopedClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;
function runTransaction(target: typeof scopedClient, input: ((tx: ExtendedTx) => Promise<unknown>) | Prisma.PrismaPromise<unknown>[], options?: TransactionOptions) {
    const scope = tenantContext.getStore()?.actorId ? requireRequestScope() : undefined;
    if (typeof input === 'function') {
        return target.$transaction(async tx => insideTransaction.run(true, async () => {
            if (scope) await applyDatabaseScope(tx, scope);
            return input(tx);
        }), options);
    }
    return insideTransaction.run(true, async () => {
        if (!scope) return target.$transaction(input, options);
        const [, ...results] = await target.$transaction([applyDatabaseScope(basePrisma, scope), ...input], options);
        return results;
    });
}

// Prisma returns a new client from $extends. Preserve the transaction wrapper on
// that client so its query extensions run on the connection that owns the scope.
function wrapScopedClient(clientToWrap: typeof scopedClient): typeof scopedClient {
    return new Proxy(clientToWrap, {
        get(target, property, receiver) {
            if (property === '$transaction') return runTransaction.bind(undefined, target);
            if (property === '$extends') {
                return (...args: unknown[]) => wrapScopedClient(Reflect.apply(target.$extends, target, args));
            }
            return Reflect.get(target, property, receiver);
        },
    });
}

export const prisma = wrapScopedClient(scopedClient);

if (process.env.NODE_ENV !== 'production') {
    globalForPrisma.prisma = basePrisma;
}
