import { Request, Response, NextFunction } from 'express';
import {
    expectCustomer, projectCustomerWire, providerResult, publicSyncLog,
    syncOrderParams, syncExpenseParams, syncQuery, syncResult, syncStatusResult,
} from '../../kernel/v1/customer.generated';
import { AccountingService } from './accounting.service';

export class AccountingController {
    static async syncOrder(req: Request, res: Response, next: NextFunction) {
        try {
            const { orderId } = syncOrderParams.parse(req.params);
            const result = projectCustomerWire(syncResult, await AccountingService.syncOrder(orderId));
            expectCustomer(result.data.log.entityType === 'order' && result.data.log.entityId === orderId);
            res.set('Cache-Control', 'private, no-store').json(result);
        } catch (error) {
            next(error);
        }
    }

    static async syncExpense(req: Request, res: Response, next: NextFunction) {
        try {
            const { expenseId } = syncExpenseParams.parse(req.params);
            const result = projectCustomerWire(syncResult, await AccountingService.syncExpense(expenseId));
            expectCustomer(result.data.log.entityType === 'expense' && result.data.log.entityId === expenseId);
            res.set('Cache-Control', 'private, no-store').json(result);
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
            const result = await AccountingService.getProviderInfo();
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(providerResult, result));
        } catch (error) {
            next(error);
        }
    }
}
