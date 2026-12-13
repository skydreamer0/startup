// Generated from packages/contracts/src/v1/probes.ts.
import { z } from 'zod';

// unauthenticated probes have no product, process or database details
export const healthResult = z.object({ status: z.literal('ok'), timestamp: z.iso.datetime({ precision: 3 }) });
export const readyResult = z.object({ status: z.literal('ready') });
export const unavailable = z.object({
    status: z.literal('not_ready'),
    code: z.enum(['DATABASE_UNAVAILABLE', 'MIGRATION_HISTORY_UNAVAILABLE', 'MIGRATIONS_PENDING',
        'MIGRATION_FAILED', 'MIGRATION_FILES_UNAVAILABLE', 'READINESS_TIMEOUT']),
});
export const probesOperations = [
    { method: 'get', path: '/health', operationId: 'readHealth', public: true,
        description: 'Liveness with server UTC time.', result: healthResult },
    { method: 'get', path: '/ready', operationId: 'readReadiness', public: true,
        description: 'Readiness without connection diagnostics.', result: readyResult, notReady: unavailable },
] as const;
