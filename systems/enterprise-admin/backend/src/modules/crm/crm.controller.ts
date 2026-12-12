import { Request, Response, NextFunction } from 'express';
import {
    crmMetricsResult, customerDetailResult, customerListResult, customerPageQuery,
    customerWriteResult, expectCustomer, interactionResult, projectCustomerWire,
} from '../../kernel/v1/customer.generated';
import { requireTenantId } from '../../lib/tenant.context';
import { CrmService } from './crm.service';

export class CrmController {
    static async getCustomers(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await CrmService.getCustomers(customerPageQuery.parse(req.query));
            const response = projectCustomerWire(customerListResult, result);
            const tenantId = requireTenantId();
            expectCustomer(response.data.data.every(row => row.tenantId === tenantId));
            res.set('Cache-Control', 'private, no-store').json(response);
        } catch (err) {
            next(err);
        }
    }

    static async getCustomerById(req: Request, res: Response, next: NextFunction) {
        try {
            const customer = await CrmService.getCustomerById(req.params.id as string);
            expectCustomer(customer.tenantId === requireTenantId() && customer.id === req.params.id);
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(customerDetailResult, customer));
        } catch (err) {
            next(err);
        }
    }

    static async createCustomer(req: Request, res: Response, next: NextFunction) {
        try {
            const customer = await CrmService.createCustomer(req.body);
            expectCustomer(customer.tenantId === requireTenantId());
            res.set('Cache-Control', 'private, no-store').status(201).json(projectCustomerWire(customerWriteResult, customer));
        } catch (err) {
            next(err);
        }
    }

    static async updateCustomer(req: Request, res: Response, next: NextFunction) {
        try {
            const customer = await CrmService.updateCustomer(req.params.id as string, req.body);
            expectCustomer(customer.tenantId === requireTenantId() && customer.id === req.params.id);
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(customerWriteResult, customer));
        } catch (err) {
            next(err);
        }
    }

    static async addInteraction(req: Request, res: Response, next: NextFunction) {
        try {
            const interaction = await CrmService.addInteraction(req.params.id as string, req.body);
            expectCustomer(interaction.tenantId === requireTenantId() && interaction.customerId === req.params.id
                && interaction.type === req.body.type && interaction.content === (req.body.content ?? null));
            res.set('Cache-Control', 'private, no-store').status(201).json(projectCustomerWire(interactionResult, interaction));
        } catch (err) {
            next(err);
        }
    }

    static async getMetrics(_req: Request, res: Response, next: NextFunction) {
        try {
            const metrics = await CrmService.getRetentionMetrics();
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(crmMetricsResult, metrics));
        } catch (err) {
            next(err);
        }
    }
}
