import { requireTenantId, tenantContext } from '../../lib/tenant.context';
import { requireV1Reply } from '../../kernel/v1/catalog.generated';
import { verifyOrderJoins } from './order-contract.generated';

// Nested includes are not separate Prisma operations. Check scope and
// identity while those columns are still present, before DTO projection.
export function orderWire(input: unknown) {
    const tenantId = requireTenantId();
    const storeId = tenantContext.getStore()?.storeId ?? tenantId;
    const data: unknown = JSON.parse(JSON.stringify(input));
    const envelope = { success: true, data };
    requireV1Reply(envelope, { tenantId, storeId });
    verifyOrderJoins(data);
    return envelope;
}
