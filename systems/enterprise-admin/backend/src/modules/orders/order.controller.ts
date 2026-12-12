import type { Request, Response, NextFunction } from 'express';
import { OrderService } from './order.service';
import { orderCreatedResponse, orderDetailResponse, orderStatusResponse,
    orderFilter, readSameOrder, visibleOrder, readOrderList, verifyPendingOrder } from './order-contract.generated';
import { orderWire } from './order-wire';

import { requireRequestScope } from '../../platform/access/request-context';
import { effectivePermissions } from '../../platform/access/capabilities';
import { withScopedTransaction } from '../../platform/access/scoped-db';

function currentReader() {
    const scope = requireRequestScope();
    return withScopedTransaction(scope, tx => effectivePermissions(tx, scope, 'read:orders'));
}

export class OrderController {
    static async create(req: Request, res: Response, next: NextFunction) {
        try {
            const order = await OrderService.createOrder(req.body);
            const result = orderCreatedResponse.parse(orderWire(order));
            const saved = verifyPendingOrder(result.data, req.body);
            res.status(201).json({ ...result, data: visibleOrder(saved, req.user?.permissions) });
        } catch (error) { next(error); }
    }

    static async list(req: Request, res: Response, next: NextFunction) {
        try {
            const filters = orderFilter.parse(req.query);
            const orders = await OrderService.getOrders(filters);
            res.json(readOrderList(orderWire(orders), filters, await currentReader()));
        } catch (error) { next(error); }
    }

    static async getById(req: Request, res: Response, next: NextFunction) {
        try {
            const id = req.params.id as string;
            const result = readSameOrder(orderDetailResponse.parse(orderWire(await OrderService.getOrderById(id))), id);
            res.json({ ...result, data: visibleOrder(result.data, await currentReader()) });
        } catch (error) { next(error); }
    }

    static async updateStatus(req: Request, res: Response, next: NextFunction) {
        try {
            const id = req.params.id as string;
            const order = await OrderService.updateStatus(id, req.body.status);
            const result = readSameOrder(orderStatusResponse.parse(orderWire(order)), id);
            res.json({ ...result, data: visibleOrder(result.data, req.user?.permissions) });
        } catch (error) { next(error); }
    }
}
