import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { requireTenantId } from '../../lib/tenant.context';
import type { CreateSupplierInput, UpdateSupplierInput } from './inventory.schema';

// These legacy foreign keys reference single IDs. Check only supplied links
// through tenant-scoped delegates, without probing the target product.
async function verifyLinks(data: { supplierId?: string; categoryId?: string }) {
    if (data.supplierId !== undefined && !await prisma.supplier.findFirst({
        where: { id: data.supplierId }, select: { id: true },
    })) throw new AppError(404, 'Supplier not found');
    if (data.categoryId !== undefined && !await prisma.productCategory.findFirst({
        where: { id: data.categoryId }, select: { id: true },
    })) throw new AppError(404, 'Category not found');
}

export class InventoryService {
    // --- Suppliers ---
    static async getSuppliers() {
        return await prisma.supplier.findMany({
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
        });
    }

    static async getSupplierById(id: string) {
        const supplier = await prisma.supplier.findUnique({
            where: { id },
            include: { products: { where: { tenantId: requireTenantId() }, orderBy: [{ name: 'asc' }, { id: 'asc' }] } },
        });
        if (!supplier) throw new AppError(404, 'Supplier not found');
        return supplier;
    }

    static async createSupplier(data: CreateSupplierInput) {
        return prisma.supplier.create({ data: { ...data, tenantId: requireTenantId() } });
    }

    static async updateSupplier(id: string, data: UpdateSupplierInput) {
        try {
            return await prisma.supplier.update({ where: { id }, data });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
                throw new AppError(404, 'Supplier not found');
            }
            throw error;
        }
    }

    // --- Products ---
    static async getProducts(query: {
        page?: string;
        limit?: string;
        lowStock?: string;
        search?: string;
    }) {
        const page = parseInt(query.page || '1');
        const limit = parseInt(query.limit || '50');
        const skip = (page - 1) * limit;
        if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 120))
            throw new AppError(400, '搜尋文字不可超過 120 字元');
        // Prisma's PostgreSQL contains uses LIKE patterns; escape metacharacters so SKU text remains literal.
        const search = query.search?.trim().replace(/[\\%_]/g, '\\$&');
        const where: Prisma.ProductWhereInput = {
            ...(query.lowStock === 'true' ? { stockQuantity: { lte: prisma.product.fields.safetyStock } } : {}),
            ...(search ? { OR: [{ sku: { contains: search, mode: 'insensitive' } }, { name: { contains: search, mode: 'insensitive' } }] } : {}),
        };

        // Page and total describe a single observation, including during intake.
        const [total, products] = await prisma.$transaction([
            prisma.product.count({ where }),
            prisma.product.findMany({
                where,
                skip,
                take: limit,
                include: { supplier: true, category: true },
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
            }),
        ], { isolationLevel: 'RepeatableRead' });

        const processedProducts = products.map((p) => ({
            ...p,
            isLowStock: p.stockQuantity <= p.safetyStock,
        }));

        return { total, page, limit, data: processedProducts };
    }

    static async getProductById(id: string) {
        const product = await prisma.product.findUnique({
            where: { id },
            include: { supplier: true, category: true },
        });
        if (!product) throw new AppError(404, 'Product not found');
        return product;
    }

    static async createProduct(data: {
        sku: string;
        name: string;
        description?: string | null;
        englishName?: string;
        strength?: string;
        dosageForm?: string;
        genericName?: string;
        nhiCode?: string;
        licenseNumber?: string;
        costPrice: number;
        retailPrice: number;
        stockQuantity?: number;
        safetyStock?: number;
        categoryId?: string;
        supplierId?: string;
    }) {
        if (data.stockQuantity !== undefined && data.stockQuantity !== 0) throw new AppError(400, '新商品從零庫存開始，請另行登記批次進貨');
        await verifyLinks(data);
        return await prisma.product.create({ data: { ...data, tenantId: requireTenantId(), stockQuantity: 0 } });
    }

    static async updateProduct(id: string, data: {
        sku?: string;
        name?: string;
        description?: string | null;
        englishName?: string | null;
        strength?: string | null;
        dosageForm?: string | null;
        genericName?: string | null;
        nhiCode?: string | null;
        licenseNumber?: string | null;
        costPrice?: number;
        retailPrice?: number;
        stockQuantity?: number;
        safetyStock?: number;
        categoryId?: string;
        supplierId?: string;
    }) {
        if (data.stockQuantity !== undefined) throw new AppError(400, '商品庫存不能直接修改，請使用庫存過帳作業');
        await verifyLinks(data);
        try {
            return await prisma.product.update({
                where: { id },
                data,
            });
        } catch (error) {
            // Missing and tenant-hidden products share the same public result.
            // Keep the scoped update atomic; do not add an existence preflight.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
                throw new AppError(404, 'Product not found');
            }
            throw error;
        }
    }
}

