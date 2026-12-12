import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { AppError } from '../../lib/errors';
import { requireTenantId } from '../../lib/tenant.context';

// Same public fields as the CRM UI, with tenantId retained for the masked
// reservation selector. Do not fetch the separate LINE delivery identity.
const profile = {
    id: true, tenantId: true, name: true, phone: true, lineUid: true, gender: true,
    birthday: true, totalSpent: true, purchaseCount: true, lastInteractionDate: true,
    lastPurchaseDate: true, createdAt: true, updatedAt: true,
} satisfies Prisma.CustomerSelect;
const interactionFields = {
    id: true, tenantId: true, customerId: true, type: true, content: true, interactedAt: true, createdAt: true,
} satisfies Prisma.InteractionSelect;

export class CrmService {
    // 1. Get Customers with filters
    static async getCustomers(query: {
        type?: 'new' | 'repeat' | '';
        hasLine?: 'true' | 'false' | '';
        page?: string;
        limit?: string;
    }) {
        const page = parseInt(query.page || '1');
        const limit = parseInt(query.limit || '20');
        const skip = (page - 1) * limit;

        const where: Prisma.CustomerWhereInput = { tenantId: requireTenantId() };

        if (query.type === 'new') {
            where.purchaseCount = { equals: 1 };
        } else if (query.type === 'repeat') {
            where.purchaseCount = { gt: 1 };
        }

        if (query.hasLine === 'true') {
            where.lineUid = { not: null };
        } else if (query.hasLine === 'false') {
            where.lineUid = null;
        }

        const [total, customers] = await prisma.$transaction([
            prisma.customer.count({ where }),
            prisma.customer.findMany({
                where,
                skip,
                take: limit,
                select: profile,
                orderBy: [{ lastInteractionDate: 'desc' }, { id: 'asc' }],
            }),
        ], { isolationLevel: 'RepeatableRead' });

        return { total, page, limit, data: customers };
    }

    // 2. Get Single Customer + Interactions
    static async getCustomerById(id: string) {
        const tenantId = requireTenantId();
        const customer = await prisma.customer.findUnique({
            where: { id, tenantId },
            select: {
                ...profile,
                interactions: {
                    where: { tenantId },
                    select: interactionFields,
                    orderBy: [{ interactedAt: 'desc' }, { id: 'asc' }],
                },
                tags: {
                    where: { tag: { tenantId } },
                    select: {
                        customerId: true, tagId: true,
                        tag: { select: { id: true, name: true, color: true, tenantId: true, createdAt: true } },
                    },
                    orderBy: { tagId: 'asc' },
                },
            },
        });

        if (!customer) throw new AppError(404, 'Customer not found');
        return customer;
    }

    // 3. Create Customer
    static async createCustomer(data: {
        name?: string;
        phone?: string;
        lineUid?: string;
        gender?: string;
        birthday?: string;
    }) {
        try {
            return await prisma.customer.create({ data: { ...data, tenantId: requireTenantId() }, select: profile });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                const fields = error.meta?.target;
                if (Array.isArray(fields) && fields.includes('phone') && fields.includes('tenant_id')) {
                    throw new AppError(409, 'Phone number already registered');
                }
            }
            throw error;
        }
    }

    // 4. Update Customer
    static async updateCustomer(id: string, data: {
        name?: string;
        phone?: string;
        lineUid?: string;
        gender?: string;
        birthday?: string;
    }) {
        return await prisma.customer.update({
            where: { id, tenantId: requireTenantId() },
            data, select: profile,
        });
    }

    // 5. Add Interaction
    static async addInteraction(customerId: string, data: { type: string; content?: string }) {
        const tenantId = requireTenantId();
        const [, interaction] = await prisma.$transaction([
            prisma.customer.update({
                where: { id: customerId, tenantId },
                data: { lastInteractionDate: new Date() },
                select: { id: true },
            }),
            prisma.interaction.create({
                data: { tenantId, customerId, type: data.type, content: data.content },
                select: interactionFields,
            }),
        ]);
        return interaction;
    }

    // 6. Retention & LTV Metrics
    static async getRetentionMetrics() {
        const tenantId = requireTenantId();
        const ninetyDaysAgo = new Date();
        ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
        const [totalCustomers, repeatCustomers, spentAgg, atRiskCustomers] = await prisma.$transaction([
            prisma.customer.count({ where: { tenantId } }),
            prisma.customer.count({ where: { tenantId, purchaseCount: { gt: 1 } } }),
            prisma.customer.aggregate({ where: { tenantId }, _sum: { totalSpent: true }, _avg: { totalSpent: true } }),
            prisma.customer.count({ where: { tenantId, lastInteractionDate: { lt: ninetyDaysAgo } } }),
        ], { isolationLevel: 'RepeatableRead' });

        return {
            totalCustomers,
            repeatCustomers,
            repurchaseRate: totalCustomers ? parseFloat(((repeatCustomers / totalCustomers) * 100).toFixed(1)) : 0,
            averageLTV: Math.round(spentAgg._avg.totalSpent || 0),
            totalRevenue: spentAgg._sum.totalSpent || 0,
            churnRate90d: totalCustomers ? parseFloat(((atRiskCustomers / totalCustomers) * 100).toFixed(1)) : 0,
            atRiskCustomers,
        };
    }
}
