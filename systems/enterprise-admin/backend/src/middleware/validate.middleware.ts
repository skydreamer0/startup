import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';

export const noQuery = z.strictObject({});

/**
 * Zod Request Validation Middleware
 * Validates req.body, req.query, and/or req.params against provided schemas.
 * Note: In Express 5, req.query is read-only — parsed query is stored in req.validatedQuery.
 */
export function validate(schemas: {
    body?: z.ZodTypeAny;
    query?: z.ZodTypeAny;
    params?: z.ZodTypeAny;
}) {
    return (req: Request, res: Response, next: NextFunction) => {
        try {
            if (schemas.body) {
                req.body = schemas.body.parse(req.body);
            }
            // Express 5 exposes a read-only query. A typed route that
            // declares only body or params has no extra selectors. In
            // particular, never silently ignore a second command or scope.
            const query = (schemas.query ?? noQuery).parse(req.query);
            if (schemas.query) (req as unknown as Record<string, unknown>).validatedQuery = query;
            if (schemas.params) {
                schemas.params.parse(req.params);
            }
            next();
        } catch (error) {
            if (error instanceof z.ZodError) {
                return res.status(400).json({
                    success: false,
                    error: {
                        code: 'VALIDATION_FAILED',
                        message: 'Request validation failed',
                        // Values, unrecognized keys, nested issues and custom error
                        // messages are not part of the public response.
                        details: error.issues.map(({ code, path }) => ({
                            code, path: path.map(key => typeof key === 'number' ? key
                                : typeof key === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) ? key : '?'),
                        })),
                    },
                });
            }
            next(error);
        }
    };
}
