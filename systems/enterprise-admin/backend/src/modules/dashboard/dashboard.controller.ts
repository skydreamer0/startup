import { Request, Response, NextFunction } from 'express';
import { dashboardResult, projectRegister } from '../../kernel/v1/register.generated';
import { DashboardService } from './dashboard.service';

export class DashboardController {
    static async getKPIs(req: Request, res: Response, next: NextFunction) {
        try {
            const kpis = await DashboardService.getKPIs(req.user?.permissions.includes('read:crm') === true);
            res.set('Cache-Control', 'no-store').status(200).json(projectRegister(dashboardResult, kpis));
        } catch (err) {
            next(err);
        }
    }
}
