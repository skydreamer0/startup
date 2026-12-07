import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken } from '../lib/jwt';
import { basePrisma } from '../lib/prisma';
import { tenantContext } from '../lib/tenant.context';
import { currentAccess } from '../platform/access/capabilities';
import { withScopedTransaction } from '../platform/access/scoped-db';
import { AppError } from '../lib/errors';

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
  }
  try {
    const payload = verifyAccessToken(header.slice(7));
    if (typeof payload.userId !== 'string' || !payload.userId.trim()
      || (payload.tenantId !== undefined && (typeof payload.tenantId !== 'string' || !payload.tenantId.trim()))
      || (payload.permissions !== undefined && (!Array.isArray(payload.permissions)
        || !payload.permissions.every(p => typeof p === 'string')))) {
      throw new AppError(401, 'Invalid access claims');
    }
    const actor = await basePrisma.user.findFirst({
      where: { id: payload.userId, status: 'active', deletedAt: null },
      select: { id: true, tenantId: true },
    });
    if (!actor || (payload.tenantId && payload.tenantId !== actor.tenantId)) {
      throw new AppError(401, 'User not found or inactive');
    }
    const tenantSelector = req.get('x-tenant-id');
    const storeSelector = req.get('x-store-id');
    // V1 enables the single primary store. A second store requires its own activation.
    if (tenantSelector && tenantSelector !== actor.tenantId) throw new AppError(401, 'Invalid tenant identity');
    if (storeSelector && storeSelector !== actor.tenantId) {
      throw new AppError(403, 'Store access denied');
    }
    const scope = { tenantId: actor.tenantId, storeId: actor.tenantId, actorId: actor.id };
    const access = await withScopedTransaction(scope, tx => currentAccess(tx, scope));
    // A deliberately attenuated legacy token stays attenuated. The live grant always sets the ceiling.
    const permissions = payload.permissions ? access.permissions.filter(p => payload.permissions!.includes(p)) : access.permissions;
    req.user = { userId: actor.id, email: access.email, permissions };
    return tenantContext.run({ ...scope, plan: access.plan, passwordAuthenticated:payload.authentication==='PASSWORD', requestPermissions: Object.freeze([...permissions]) }, next);
  } catch (error) {
    const status = error instanceof AppError ? error.statusCode : 401;
    return res.status(status).json({ success: false, error: {
      code: status === 403 ? 'FORBIDDEN' : 'TOKEN_INVALID', message: 'Authentication or store access denied',
    } });
  }
}
