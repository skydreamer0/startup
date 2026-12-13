import { Request, Response, NextFunction } from 'express';
import { UsersService, ServiceError } from './users.service';
import type { ListUsersQuery } from './users.schema';
import {
    identityWire, usersResponse, userResponse, userCreatedResponse, userUpdatedResponse, userDeletedResponse,
} from '../../kernel/v1/identity.generated';

const usersService = new UsersService();

export class UsersController {
    /**
     * GET /users
     */
    async list(req: Request, res: Response, next: NextFunction) {
        try {
            const query = (req.validatedQuery || req.query) as unknown as ListUsersQuery;
            const result = await usersService.list(query);

            res.json(identityWire(usersResponse, result.users, result.meta));
        } catch (error) {
            next(error);
        }
    }

    /**
     * GET /users/:id
     */
    async getById(req: Request, res: Response, next: NextFunction) {
        try {
            const user = await usersService.getById(req.params.id as string);

            if (!user) {
                return res.status(404).json({
                    success: false,
                    error: { code: 'NOT_FOUND', message: 'User not found' },
                });
            }

            res.json(identityWire(userResponse, user));
        } catch (error) {
            next(error);
        }
    }

    /**
     * POST /users
     */
    async create(req: Request, res: Response, next: NextFunction) {
        try {
            const user = await usersService.create(req.body, req.user!.userId);

            res.status(201).json(identityWire(userCreatedResponse, user));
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
     * PUT /users/:id
     */
    async update(req: Request, res: Response, next: NextFunction) {
        try {
            // Wire version fields are not part of the stored audit change.
            const { email, fullName, status, roleIds } = req.body;
            const user = await usersService.update(req.params.id as string, {
                ...(email !== undefined && { email }),
                ...(fullName !== undefined && { fullName }),
                ...(status !== undefined && { status }),
                ...(roleIds !== undefined && { roleIds }),
            }, req.user!.userId);

            res.json(identityWire(userUpdatedResponse, user));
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
     * DELETE /users/:id
     */
    async delete(req: Request, res: Response, next: NextFunction) {
        try {
            const result = await usersService.delete(req.params.id as string, req.user!.userId);

            res.json(identityWire(userDeletedResponse, result));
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
}
