import type { Request, RequestHandler } from 'express';
import type { z } from 'zod';

export type AccessDenied = (request: Request) => Promise<void>;

type PlanLevel = 'free' | 'starter' | 'pro';

export interface RoutePolicyAdapters {
  auth: RequestHandler;
  requirePlan: (plan: PlanLevel, onDenied?: AccessDenied) => RequestHandler;
  requirePermission: (permission: string, onDenied?: AccessDenied) => RequestHandler;
  validate: (schemas: RouteValidationSchemas) => RequestHandler;
}

export interface RouteValidationSchemas {
  body?: z.ZodTypeAny;
  query?: z.ZodTypeAny;
  params?: z.ZodTypeAny;
}

export interface RoutePolicy {
  auth?: boolean;
  public?: boolean;
  plan?: PlanLevel;
  permission?: string;
  onDenied?: AccessDenied;
  beforeValidation?: RequestHandler[];
  validation?: RouteValidationSchemas;
}

export function createRoutePolicy(adapters: RoutePolicyAdapters, policy: RoutePolicy = {}): RequestHandler[] {
  if (policy.public) return [];
  const audit: [] | [AccessDenied] = policy.onDenied ? [policy.onDenied] : [];

  return [
    ...(policy.auth === false ? [] : [adapters.auth]),
    ...(policy.plan ? [adapters.requirePlan(policy.plan, ...audit)] : []),
    ...(policy.permission ? [adapters.requirePermission(policy.permission, ...audit)] : []),
    ...(policy.beforeValidation ?? []),
    ...(policy.validation ? [adapters.validate(policy.validation)] : []),
  ];
}

export function createRoutePolicyFactory(adapters: RoutePolicyAdapters) {
  return (policy: RoutePolicy = {}) => createRoutePolicy(adapters, policy);
}
