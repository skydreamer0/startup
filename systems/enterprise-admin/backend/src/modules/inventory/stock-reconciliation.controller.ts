import { Request, Response, NextFunction } from 'express';
import { StockReconciliationService } from './stock-reconciliation.service';

import { reconciliationResponse } from './stock-reconciliation.generated';

export class StockReconciliationController {
    static async list(req: Request, res: Response, next: NextFunction) {
        try {
            const data = await StockReconciliationService.list(req.query.page, undefined, req.query.differenceOnly);
            res.status(200).json(reconciliationResponse.parse({ success: true, data }));
        } catch (error) { next(error); }
    }
}
