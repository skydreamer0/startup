import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';

type Phase = 'idle' | 'sending' | 'uncertain';
type Entity = '商品' | '供應商' | '批次' | '班別' | '舊日結' | '推播歷史' | '拋轉紀錄';

// A route change can unmount a form before the POST settles. Keep only its
// phase in this session's memory. Never cache the draft or the receipt here.
function makeRegistry() {
    const phases = new Map<string, Phase>();
    const listeners = new Set<() => void>();
    return {
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        read: (key: string): Phase => phases.get(key) ?? 'idle',
        set(key: string, next: Phase) {
            if (next === 'idle') phases.delete(key);
            else phases.set(key, next);
            listeners.forEach(listener => listener());
        },
    };
}
const sessions = new WeakMap<QueryClient, ReturnType<typeof makeRegistry>>();

export function useUnkeyedReview(entity: Entity, scope: string, unavailable: boolean) {
    const client = useQueryClient();
    const registry = useMemo(() => {
        const entry = sessions.get(client) ?? makeRegistry();
        sessions.set(client, entry);
        return entry;
    }, [client]);
    const key = entity + scope;
    const read = () => registry.read(key);
    const phase = useSyncExternalStore(registry.subscribe, read, read);
    const active = useRef(false);
    const ownsEditor = useRef(false);
    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);
    useLayoutEffect(() => {
        if (unavailable) ownsEditor.current = false;
    }, [unavailable]);

    function begin(creating = true) {
        if (!active.current || unavailable || (creating && read() !== 'idle')) return false;
        ownsEditor.current = true;
        if (creating) registry.set(key, 'sending');
        return true;
    }
    function acknowledge() {
        if (active.current && read() === 'uncertain') registry.set(key, 'idle');
    }
    function settle(unknown: boolean, creating = true) {
        // Even a confirmed late reply cannot refresh a different editor's list.
        const current = active.current && ownsEditor.current;
        if (creating) registry.set(key, unknown || !current ? 'uncertain' : 'idle');
        return current;
    }
    return {
        active, begin, settle, blocked: phase !== 'idle', uncertain: phase === 'uncertain',
        notice: { phase, acknowledge, entity },
    };
}

// Validation happens before begin(). A transport timeout, a bad 2xx receipt,
// or an unavailable service cannot prove that the write did not commit.
export function unkeyedResultUnknown(error: unknown) {
    const status = (error as { response?: { status?: number } } | null)?.response?.status;
    return !status || ![400, 401, 403, 404, 405, 409, 412, 413, 415, 422, 429].includes(status);
}

type ListResult = {
    dataUpdatedAt: number;
    isSuccess: boolean;
    fetchStatus: string;
};
type ReviewProps = ReturnType<typeof useUnkeyedReview>['notice'] & {
    hint: string;
    action?: string;
    pendingLabel?: string;
    acknowledgement?: string;
    onAcknowledged?: () => void;
    canReview: boolean;
    fetching: boolean;
    visibleAt: number | undefined;
    reload: (options: { throwOnError: true }) => Promise<ListResult>;
};
const reviewButton = { minHeight: 44, maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' } as const;

// Mounted only outside the editor. The caller keys this panel to the exact
// list filters and page, so a late read cannot unlock a different result.
export function UnkeyedReviewNotice({ phase, entity, acknowledge, hint, canReview, fetching, visibleAt, reload,
    action = `新增${entity}`, pendingLabel, acknowledgement = '已核對清單，解除新增限制', onAcknowledged }: ReviewProps) {
    const title = useRef<HTMLParagraphElement>(null);
    const checking = useRef(false);
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const [reviewedAt, setReviewedAt] = useState<number>();
    const ready = canReview && !busy && !fetching && visibleAt != null && reviewedAt === visibleAt;
    useEffect(() => { if (phase === 'uncertain') title.current?.focus(); }, [phase]);
    useEffect(() => {
        if (!canReview || phase !== 'uncertain') setReviewedAt(undefined);
    }, [canReview, phase]);

    async function review() {
        if (checking.current || phase !== 'uncertain' || !canReview || fetching) return;
        checking.current = true;
        setBusy(true);
        setFailed(false);
        setReviewedAt(undefined);
        try {
            const result = await reload({ throwOnError: true });
            // Cancellation can resolve refetch with the previous successful
            // snapshot. Only a distinct read may unlock acknowledgement.
            if (result.isSuccess && result.fetchStatus === 'idle'
                && result.dataUpdatedAt > 0 && result.dataUpdatedAt !== visibleAt) setReviewedAt(result.dataUpdatedAt);
            else setFailed(true);
        } catch {
            setFailed(true);
        } finally {
            checking.current = false;
            setBusy(false);
        }
    }

    if (phase === 'idle') return null;
    if (phase === 'sending') return <p role="status">{pendingLabel ?? `正在送出${entity}，請勿重複送出。`}</p>;
    return (
        <section className="card" aria-label={`${action}核對`}>
            <p role="alert" tabIndex={-1} ref={title}>{action}結果未確認，請勿直接重送。{hint}</p>
            <button type="button" className="btn btn-ghost" style={reviewButton} disabled={!canReview || busy || fetching} onClick={review}>
                重新讀取{entity}清單
            </button>
            <p role="status">{busy ? '正在重新讀取…' : failed ? '重新讀取失敗，請確認權限與連線後再試。'
                : ready ? '清單已更新。請自行核對原紀錄。若仍無法判定，請洽管理者。'
                    : '請先重新讀取清單，舊資料無法確認本次結果。'}</p>
            <button type="button" className="btn btn-primary" style={reviewButton} disabled={!ready}
                onClick={() => {
                    if (!ready || checking.current) return;
                    acknowledge();
                    onAcknowledged?.();
                }}>
                {acknowledgement}
            </button>
        </section>
    );
}
