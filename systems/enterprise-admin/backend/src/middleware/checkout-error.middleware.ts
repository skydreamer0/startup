import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { describeCheckoutFailure } from '../platform/commands/command-error.generated';

// Installed only on the two command routes, ahead of authentication and validation.
// Existing middleware may send a response directly instead of delegating to next(error).
export const checkoutErrorContract: RequestHandler = (_req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = body => {
    if (res.statusCode < 400 || body?.success !== false || !body.error) return sendJson(body);
    return sendJson({ ...body, error: { ...body.error, command: describeCheckoutFailure(res.statusCode, randomUUID()) } });
  };
  next();
};
