import { Request, Response, NextFunction } from 'express';
import { RolesService } from './roles.service';
import { ServiceError } from '../users/users.service';
import { roleSetHeaders } from '../../kernel/v1/role-set.generated';
import {
    identityWire, permissionsResponse, rolesResponse, roleCreatedResponse, roleUpdatedResponse,
} from '../../kernel/v1/identity.generated';

const rolesService = new RolesService();

export class RolesController {
    /**
     * GET /roles
     */
    async list(_req: Request, res: Response, next: NextFunction) {
        try {
            const roles = await rolesService.list();
            res.setHeader(roleSetHeaders.support, roleSetHeaders.version);
            res.setHeader('Access-Control-Expose-Headers', roleSetHeaders.support);
            res.setHeader('Cache-Control', 'private, no-store');
            res.json(identityWire(rolesResponse, roles));
        } catch (error) {
            next(error);
        }
    }

    /**
     * POST /roles
     */
    async create(req: Request, res: Response, next: NextFunction) {
        try {
            const role = await rolesService.create(req.body);
            res.status(201).json(identityWire(roleCreatedResponse, role));
        } catch (error) {
            if (error instanceof ServiceError) {
                return res.status(error.statusCode).json({
                    success: false,
                    error: { code: 'CONFLICT', message: error.message },
                });
            }
            next(error);
        }
    }

    /**
     * PUT /roles/:id/permissions
     */
    async updatePermissions(req: Request, res: Response, next: NextFunction) {
        try {
            const ifMatch = req.get(roleSetHeaders.condition);
            const role = await rolesService.updatePermissions(req.params.id as string, req.body, ifMatch);
            const result = identityWire(roleUpdatedResponse, role);
            if (ifMatch !== undefined) {
                res.setHeader(roleSetHeaders.matched, ifMatch);
                res.setHeader('Access-Control-Expose-Headers', roleSetHeaders.matched);
            }
            res.json(result);
        } catch (error) {
            if (error instanceof ServiceError) {
                return res.status(error.statusCode).json({
                    success: false,
                    error: { code: 'NOT_FOUND', message: error.message },
                });
            }
            next(error);
        }
    }

    /**
     * GET /roles/permissions
     */
    async listPermissions(_req: Request, res: Response, next: NextFunction) {
        try {
            const permissions = await rolesService.listPermissions();
            res.json(identityWire(permissionsResponse, permissions));
        } catch (error) {
            next(error);
        }
    }
}
