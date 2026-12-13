import { useSyncExternalStore } from 'react';
import { currentAuthGeneration, subscribeAuthGeneration } from '../api/authSession';
import { useAuth } from './authContext';

// Local query identity only. Remount open editors on account, session or
// grant changes, even when React keeps the same route and the same user ID.
export function useReaderSession() {
    const { user, loading } = useAuth();
    const generation = useSyncExternalStore(subscribeAuthGeneration, currentAuthGeneration, currentAuthGeneration);
    const scope = JSON.stringify([user?.id ?? null, generation, user?.permissions ?? []]);
    return { user, loading, scope };
}
