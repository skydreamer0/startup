import { Request, Response, NextFunction } from 'express';
import { tenantContext } from '../lib/tenant.context';
import { basePrisma } from '../lib/prisma';
import { verifyRefreshToken } from '../lib/jwt';

// Only bootstrap endpoints resolve a workspace before authentication. Protected
// handlers receive their context exclusively from authMiddleware.
const bootstrap = new Set(['/auth/login', '/auth/refresh', '/pos/staff-login', '/line/webhook']);
export async function setTenantContext(req: Request, res: Response, next: NextFunction) {
  const path = req.path.toLowerCase().replace(/\/$/, '');
  if (req.method !== 'POST' || !bootstrap.has(path)) {
    // Preserve v1's missing-workspace response. Only authMiddleware may install
    // a protected request scope, including on installations with a default tenant.
    if (!req.headers.authorization && !req.get('x-tenant-id')) {
      try {
        const workspace = await basePrisma.tenant.findUnique({ where: { slug: 'default' }, select: { id: true } });
        if (!workspace) throw new Error('missing workspace');
      } catch {
        return res.status(400).json({ success: false, error: { code: 'TENANT_REQUIRED', message: 'A valid tenant context is required.' } });
      }
    }
    return next();
  }
  try {
    let selector = req.get('x-tenant-id');
    if (path === '/auth/refresh') {
      const token = verifyRefreshToken(req.body.refreshToken);
      const actor = await basePrisma.user.findUnique({ where: { id: token.userId }, select: { tenantId: true } });
      if (!actor || (selector && selector !== actor.tenantId)) throw new Error('invalid refresh');
      selector = actor.tenantId;
    }
    // This installation has one provider secret. A webhook header cannot select an unrelated tenant.
    const where = selector && path !== '/line/webhook' ? { id: selector } : { slug: 'default' };
    const tenant = await basePrisma.tenant.findUnique({ where, select: { id: true, plan: true } });
    if (!tenant || (selector && selector !== tenant.id)) throw new Error('unknown bootstrap selector');
    return tenantContext.run({ tenantId: tenant.id, plan: tenant.plan }, next);
  } catch {
    const refresh = path === '/auth/refresh';
    return res.status(refresh ? 401 : 400).json({ success: false, error: {
      code: refresh ? 'TOKEN_INVALID' : 'TENANT_REQUIRED', message: 'Unable to resolve workspace',
    } });
  }
}
