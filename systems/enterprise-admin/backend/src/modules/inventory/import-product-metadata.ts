import { prisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { InventoryService } from './inventory.service';

interface ProductMetadata {
    sku: string;
    name: string;
    description?: string | null;
    costPrice: number;
    retailPrice: number;
    safetyStock?: number;
}

export async function importProductMetadata(row: ProductMetadata, onExisting: 'skip' | 'update') {
    const tenantId = requireTenantId();
    const existing = await prisma.product.findFirst({
        where: { sku: row.sku, tenantId }, select: { id: true },
    });
    // Imported quantities are a snapshot. Only these catalog fields can enter either write.
    const metadata = {
        name: row.name, description: row.description, costPrice: row.costPrice,
        retailPrice: row.retailPrice, safetyStock: row.safetyStock,
    };
    if (existing) {
        if (onExisting === 'skip') return 'skipped';
        await InventoryService.updateProduct(existing.id, metadata);
        return 'updated';
    }
    await InventoryService.createProduct({ sku: row.sku, ...metadata });
    return 'created';
}
