import { Request, Response, NextFunction } from 'express';
import type { AccessDenied } from '../lib/route-policy';

/**
 * RBAC Permission Guard
 * Usage: router.get('/users', authMiddleware, requirePermission('users:read'), handler)
 *
 * Checks if req.user.permissions includes the required permission string.
 * Must be placed AFTER authMiddleware in the chain.
 */
export function requirePermission(permission: string, onDenied?: AccessDenied) {
    return (req: Request, res: Response, next: NextFunction) => {
        if (!req.user) {
            return res.status(401).json({
                success: false,
                error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
            });
        }

        if (!req.user.permissions.includes(permission)) {
            const reject = () => res.status(403).json({
                success: false,
                error: {
                    code: 'FORBIDDEN',
                    message: `Missing required permission: ${permission}`,
                },
            });
            return onDenied ? onDenied(req).then(reject, next) : reject();
        }

        next();
    };
}
