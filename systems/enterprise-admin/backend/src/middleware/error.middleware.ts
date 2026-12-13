import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../lib/errors';

// Raw parser, validation and persistence errors may carry the original input.
// Keep diagnostics independent of request contents in all environments.
export function errorMiddleware(err: unknown, _req: Request, res: Response, next: NextFunction) {
    if (res.headersSent) return next(err);
    const app = err instanceof AppError ? err : null;
    const kind = err && typeof err === 'object' && 'type' in err ? err.type : null;
    const malformed = kind === 'entity.parse.failed';
    const oversized = kind === 'entity.too.large';
    const status = app?.statusCode ?? (malformed ? 400 : oversized ? 413 : 500);
    const code = app?.errorCode ?? (malformed ? 'VALIDATION_FAILED' : oversized ? 'BODY_TOO_LARGE' : 'INTERNAL_ERROR');
    const message = status >= 500 ? 'Internal server error'
        : app?.message ?? (oversized ? 'Request payload too large' : 'Request validation failed');
    if (status >= 500) console.error('Request failed', { status, code });
    res.set('Cache-Control', 'private, no-store').status(status).json({ success: false, error: { code, message } });
}
