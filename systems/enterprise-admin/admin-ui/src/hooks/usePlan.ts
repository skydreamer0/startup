import { useReaderSession } from './useReaderSession';
import { useQuery } from '@tanstack/react-query';
import { identityApi, type CurrentPlan } from '../api/identity';

export type PlanName = CurrentPlan['plan'];
export type PlanInfo = CurrentPlan;

const PLAN_HIERARCHY: Record<PlanName, number> = {
    free: 0,
    starter: 1,
    pro: 2,
};

async function fetchPlan(): Promise<PlanInfo> {
    return identityApi.plan();
}

/**
 * TanStack Query hook returning the current tenant's plan info.
 * Cached for the session — plan rarely changes during a session.
 */
export function usePlan(enabled = true) {
    const { user, loading, scope } = useReaderSession();
    const ready = enabled && !!user?.id && !loading;
    const result = useQuery<PlanInfo>({
        queryKey: ['tenant', 'plan', scope],
        enabled: ready,
        retry: false,
        queryFn: fetchPlan,
        staleTime: 5 * 60 * 1000,
    });
    return { ...result, data: ready && !result.isError ? result.data : undefined };
}

/**
 * Compare two plans. Returns true if `current` is at least `required`.
 */
export function planMeets(current: PlanName | undefined, required: PlanName): boolean {
    if (!current) return false;
    return PLAN_HIERARCHY[current] >= PLAN_HIERARCHY[required];
}
