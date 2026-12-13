import { Request, Response, NextFunction } from 'express';
import { validateSignature } from '@line/bot-sdk';
import {
    broadcastBody, broadcastResult, broadcastsQuery, broadcastsResult, expectCustomer, lineWebhookBody,
    noCustomerQuery, projectCustomerWire, pushBody, pushParams, pushResult, webhookResult,
} from '../../kernel/v1/customer.generated';
import { requireTenantId } from '../../lib/tenant.context';
import { LineService } from './line.service';
import { AppError } from '../../lib/errors';
import { env } from '../../config/env';

export class LineController {
    static async broadcast(req: Request, res: Response, next: NextFunction) {
        try {
            const { segment, title, content } = broadcastBody.parse(req.body);
            const userId = req.user?.userId;
            if (!userId) {
                throw new AppError(401, 'Authentication required', 'UNAUTHORIZED');
            }
            const result = await LineService.broadcastToSegment(segment, title, content, userId);
            expectCustomer(result.tenantId === requireTenantId() && result.createdBy === userId
                && result.targetSegment === segment && result.content === content && result.title === title);
            res.set('Cache-Control', 'private, no-store').status(201).json(projectCustomerWire(broadcastResult, result));
        } catch (err) {
            next(err);
        }
    }

    static async push(req: Request, res: Response, next: NextFunction) {
        try {
            const { customerId } = pushParams.parse(req.params);
            const { text } = pushBody.parse(req.body);
            const result = await LineService.pushMessage(customerId, text);
            expectCustomer(result.customerId === customerId);
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(pushResult, result));
        } catch (err) {
            next(err);
        }
    }

    static async listBroadcasts(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await LineService.listBroadcasts(broadcastsQuery.parse(req.query));
            const tenantId = requireTenantId();
            expectCustomer(result.data.every(row => row.tenantId === tenantId));
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(broadcastsResult, result));
        } catch (err) {
            next(err);
        }
    }

    /**
     * LINE Webhook endpoint. Validates the X-Line-Signature header before
     * delegating to the service. No auth/plan middleware — LINE servers
     * (not our users) call this endpoint.
     */
    static async webhook(req: Request, res: Response, next: NextFunction) {
        try {
            if (!env.LINE_CHANNEL_SECRET) {
                throw new AppError(503, 'LINE webhook not configured', 'INTEGRATION_NOT_CONFIGURED');
            }
            const signature = req.header('x-line-signature') ?? '';
            const rawBody = JSON.stringify(req.body ?? {});
            const valid = validateSignature(rawBody, env.LINE_CHANNEL_SECRET, signature);
            if (!valid) {
                throw new AppError(401, 'Invalid LINE signature', 'INVALID_SIGNATURE');
            }
            // Parse only after validating the original provider envelope.
            const parsed = lineWebhookBody.safeParse(req.body);
            if (!parsed.success || !noCustomerQuery.safeParse(req.query).success) {
                throw new AppError(400, 'Invalid LINE webhook envelope', 'VALIDATION_FAILED');
            }
            const result = await LineService.handleWebhookEvents(parsed.data.events);
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(webhookResult, result));
        } catch (err) {
            next(err);
        }
    }
}
