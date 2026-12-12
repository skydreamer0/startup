import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { isAxiosError } from 'axios';
import { expiryAssistantResponse } from '../../../../packages/contracts/src/v2/near-expiry-assistant';
import api from '../../api/client';
import type { InventoryOverview } from '../../api/inventoryOverview';
import { WorkstationIcon } from '../../components/WorkstationIcon';
import { ExpiryAssistant } from './ExpiryAssistant';
import './InventoryExtensionSlot.css';

type SlotProps = {
    snapshot: InventoryOverview;
    select: (id: string, opener: HTMLButtonElement) => void;
    filter: (status: 'expired' | 'near-expiry') => void;
    recheckAccess: () => void;
};
type State = 'closed' | 'loading' | 'disabled' | 'failed' | { previewLimit: number };

class SlotBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        return this.state.failed
            ? <p role="alert">助理無法顯示，請改用下方清單或收合後重試。</p>
            : this.props.children;
    }
}

// The host remounts the slot on a different authenticated snapshot. It supplies
// a bounded copy of visible fields and navigation actions, never query/store access.
export function InventoryExtensionSlot({ snapshot, select, filter, recheckAccess }: SlotProps) {
    const [state, setState] = useState<State>('closed');
    const pending = useRef<AbortController | null>(null);
    useEffect(() => () => pending.current?.abort(), []);

    async function open() {
        const request = new AbortController();
        pending.current?.abort();
        pending.current = request;
        setState('loading');
        const timeout = setTimeout(() => {
            request.abort();
            setState('failed');
        }, 5000);
        request.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
        try {
            const response = await api.get<unknown>('/extensions/near-expiry-assistant', { signal: request.signal });
            if (request.signal.aborted) return;
            if (response.status !== 200) throw new Error('無法核對擴充設定');
            const { data } = expiryAssistantResponse.parse(response.data);
            if (data.storeId !== snapshot.storeId) {
                setState('failed');
                recheckAccess();
                return;
            }
            setState(data.config ?? 'disabled');
        } catch (error) {
            if (request.signal.aborted) return;
            setState('failed');
            if (isAxiosError(error) && [401, 403].includes(error.response?.status ?? 0)) recheckAccess();
        } finally {
            clearTimeout(timeout);
            if (pending.current === request) pending.current = null;
        }
    }

    function toggle() {
        if (state === 'closed') void open();
        else {
            pending.current?.abort();
            setState('closed');
        }
    }
    return <div className="iw-extension">
        <button type="button" id="iw-expiry-toggle" onClick={toggle}
            aria-expanded={state !== 'closed'} aria-controls="iw-expiry-panel">
            <WorkstationIcon name="time" size={18}/>效期助理
            <WorkstationIcon name={state === 'closed' ? 'right' : 'down'} size={16}/>
        </button>
        <div id="iw-expiry-panel" hidden={state === 'closed'} role="region" aria-labelledby="iw-expiry-toggle">
            {state === 'loading' && <p role="status">確認本店設定中…</p>}
            {state === 'disabled' && <p role="status">本店未啟用效期助理。可用「狀態」篩選到期品項。</p>}
            {state === 'failed' && <div role="alert">無法開啟效期助理。可繼續查詢庫存。 <button type="button" onClick={() => void open()}>重試</button></div>}
            {typeof state === 'object' && <SlotBoundary>
                <ExpiryAssistant page={snapshot.page} limit={state.previewLimit}
                    counts={{ expired: snapshot.summary.expired, nearExpiry: snapshot.summary.nearExpiry }}
                    items={snapshot.items.map(({ id, name, sku, expiredQuantity, nearExpiryQuantity, nextExpiryDate, stockUnitLabel }) =>
                        ({ id, name, sku, expiredQuantity, nearExpiryQuantity, nextExpiryDate, stockUnitLabel }))}
                    select={select} filter={filter} />
            </SlotBoundary>}
        </div>
    </div>;
}
