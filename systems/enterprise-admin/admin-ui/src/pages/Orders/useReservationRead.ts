import { useQuery } from '@tanstack/react-query';
import { AccessChanged, denied, type Scope } from '../../api/reservations';

export type Session = { actor: string; generation: number; instance: string; current: () => boolean; deny: () => void };
export type Reader = Session & { scope: Scope };

// Scope is first determined by the queue response. Never show stale snapshots
// while a different filter, session, history page or location is being checked.
export function useReservationRead<T>(session: Session | Reader, key: unknown[], read: (signal: AbortSignal) => Promise<T>, enabled = true) {
    const query = useQuery({
        queryKey: ['reservation-admin', session.actor, session.generation, session.instance,
            'scope' in session ? session.scope : null, ...key],
        queryFn: async ({ signal }) => {
            try {
                if (!session.current()) throw new AccessChanged();
                const value = await read(signal);
                if (!session.current() || signal.aborted) throw new AccessChanged();
                return value;
            } catch (error) {
                if (!signal.aborted && denied(error)) session.deny();
                // Do not publish the original HTTP error/config (including CRM
                // responses or credentials) to observers or query diagnostics.
                throw new Error('未能核對本店資料');
            }
        },
        retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false, enabled,
    });
    return {
        data: query.isSuccess && !query.isFetching && enabled ? query.data : undefined,
        failed: query.isError || query.fetchStatus === 'paused',
        reload: () => void query.refetch({ cancelRefetch: false }),
    };
}
