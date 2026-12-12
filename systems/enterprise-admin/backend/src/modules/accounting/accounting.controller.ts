import { Request, Response, NextFunction } from 'express';
import {
    expectCustomer, projectCustomerWire, providerResult, publicSyncLog, simulationHandshake, simulationRequest,
    syncOrderParams, syncExpenseParams, syncQuery, syncResult, syncStatusResult,
} from '../../kernel/v1/customer.generated';
import { AccountingService } from './accounting.service';

// All three entry points use the same scoped service, locked source and
// receipt projection. No separate demo ledger or provider selection here.
async function respondSimulation(res: Response, entityType: 'order' | 'expense', entityId: string) {
    const record = entityType === 'order'
        ? await AccountingService.syncOrder(entityId)
        : await AccountingService.syncExpense(entityId);
    const result = projectCustomerWire(syncResult, record);
    expectCustomer(result.data.log.entityType === entityType && result.data.log.entityId === entityId);
    res.set('Cache-Control', 'private, no-store').json(result);
}

export class AccountingController {
    static async simulate(req: Request, res: Response, next: NextFunction) {
        try {
            const { entityType, entityId } = simulationRequest.parse(req.body);
            await respondSimulation(res, entityType, entityId);
        } catch (error) {
            next(error);
        }
    }

    static async syncOrder(req: Request, res: Response, next: NextFunction) {
        try {
            const { orderId } = syncOrderParams.parse(req.params);
            await respondSimulation(res, 'order', orderId);
        } catch (error) {
            next(error);
        }
    }

    static async syncExpense(req: Request, res: Response, next: NextFunction) {
        try {
            const { expenseId } = syncExpenseParams.parse(req.params);
            await respondSimulation(res, 'expense', expenseId);
        } catch (error) {
            next(error);
        }
    }

    static async getSyncStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const result = projectCustomerWire(syncStatusResult, await AccountingService.getSyncStatus(syncQuery.parse(req.query)));
            result.data.data = result.data.data.map(publicSyncLog);
            res.set('Cache-Control', 'private, no-store').json(result);
        } catch (error) {
            next(error);
        }
    }

    static async getProviderInfo(_req: Request, res: Response, next: NextFunction) {
        try {
            const result = projectCustomerWire(providerResult, await AccountingService.getProviderInfo());
            if (result.data.name === 'mock' && result.data.configured) {
                res.set(simulationHandshake.header, simulationHandshake.version);
                res.set('Access-Control-Expose-Headers', simulationHandshake.header);
            }
            res.set('Cache-Control', 'private, no-store').json(result);
        } catch (error) {
            next(error);
        }
    }
}
