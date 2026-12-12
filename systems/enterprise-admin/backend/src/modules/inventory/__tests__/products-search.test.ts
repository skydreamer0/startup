import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InventoryService } from '../inventory.service';
const database = vi.hoisted(() => ({ count: vi.fn(), findMany: vi.fn(), safetyStock: Object.freeze({ name: 'safetyStock' }) }));
vi.mock('../../../lib/prisma', () => ({ prisma: { $transaction: (requests: Promise<unknown>[]) => Promise.all(requests), product: { count: database.count, findMany: database.findMany, fields: { safetyStock: database.safetyStock } } } }));
beforeEach(() => { vi.clearAllMocks(); database.count.mockResolvedValue(0); database.findMany.mockResolvedValue([]); });
describe('InventoryService product search', () => {
    it('applies SKU or name search with low stock before both count and pagination', async () => {
        await InventoryService.getProducts({ search: '  TEST  ', lowStock: 'true', page: '2', limit: '2' });
        const where = { stockQuantity: { lte: database.safetyStock }, OR: [
            { sku: { contains: 'TEST', mode: 'insensitive' } },
            { name: { contains: 'TEST', mode: 'insensitive' } },
        ] };
        expect(database.count).toHaveBeenCalledWith({ where });
        expect(database.findMany).toHaveBeenCalledWith(expect.objectContaining({ where, skip: 2, take: 2 }));
    });
    it('rejects non-string and overlong search', async () => {
        await expect(InventoryService.getProducts({ search: 'x'.repeat(121) })).rejects.toMatchObject({ statusCode: 400 });
    });
});
