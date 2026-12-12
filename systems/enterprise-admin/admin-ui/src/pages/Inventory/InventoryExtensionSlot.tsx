import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { isAxiosError } from 'axios';
import { expiryAssistantResponse } from '../../../../packages/contracts/src/v2/near-expiry-assistant';
import { replenishmentPreviewResponse } from '../../../../packages/contracts/src/v2/replenishment-preview';
import { readExpiryAssistantV1, readReplenishmentPreviewV1 } from '../../api/contract-client.generated';
import type { InventoryOverview, InventoryOverviewItem } from '../../api/inventoryOverview';
import { WorkstationIcon } from '../../components/WorkstationIcon';
import { ExpiryAssistant } from './ExpiryAssistant';
import { ReplenishmentPreview } from './ReplenishmentPreview';
import './InventoryExtensionSlot.css';

type SlotProps = { recheckAccess: () => void } & ({
    snapshot: InventoryOverview;
    select: (id: string, opener: HTMLButtonElement) => void;
    filter: (status: 'expired' | 'near-expiry') => void;
} | {
    row: InventoryOverviewItem;
    storeId: string;
    observedAt: string;
});
type State = 'closed' | 'loading' | 'disabled' | 'failed' | 'preview' | { previewLimit: number };

class SlotBoundary extends Component<{ title: string; children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        return this.state.failed
            ? <p role="alert">{this.props.title}無法顯示，請改看下方資料或收合後重試。</p>
            : this.props.children;
    }
}

// The host remounts each reader on a different authenticated snapshot. Only
// the selected reader gets a bounded copy, never a query/store client.
export function InventoryExtensionSlot(props: SlotProps) {
    const preview = 'row' in props;
    const storeId = preview ? props.storeId : props.snapshot.storeId;
    const title = preview ? '補貨試算' : '效期助理';
    const prefix = preview ? 'iw-replenishment' : 'iw-expiry';
    const [state, setState] = useState<State>('closed');
    const pending = useRef<AbortController | null>(null);
    const toggleButton = useRef<HTMLButtonElement>(null);
    const panel = useRef<HTMLDivElement>(null);

    function close() {
        pending.current?.abort();
        setState('closed');
    }
    useEffect(() => {
        function hide() { if (document.hidden) close(); }
        if (preview) {
            document.addEventListener('visibilitychange', hide);
            window.addEventListener('pagehide', close);
            window.addEventListener('offline', close);
        }
        return () => {
            pending.current?.abort();
            document.removeEventListener('visibilitychange', hide);
            window.removeEventListener('pagehide', close);
            window.removeEventListener('offline', close);
        };
    }, [preview]);

    async function check() {
        function replaceControls(next: 'failed' | 'disabled' | 'loading') {
            // Preserve keyboard context only if the active field is about to disappear.
            if (panel.current?.contains(document.activeElement)) toggleButton.current?.focus();
            setState(next);
        }
        const request = new AbortController();
        pending.current?.abort();
        pending.current = request;
        if (state !== 'preview') replaceControls('loading');
        const timeout = setTimeout(() => {
            request.abort();
            replaceControls('failed');
        }, 5000);
        request.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
        try {
            const response = await (preview
                ? readReplenishmentPreviewV1({ signal: request.signal })
                : readExpiryAssistantV1({ signal: request.signal }));
            if (request.signal.aborted) return false;
            if (response.status !== 200) throw new Error('無法核對擴充設定');
            const { data } = (preview ? replenishmentPreviewResponse : expiryAssistantResponse).parse(response.data);
            if (data.storeId !== storeId) {
                replaceControls('failed');
                props.recheckAccess();
                return false;
            }
            if (data.config === null) {
                replaceControls('disabled');
                return false;
            }
            setState(data.id === 'near-expiry-assistant' ? data.config : 'preview');
            return true;
        } catch (error) {
            if (request.signal.aborted) return false;
            replaceControls('failed');
            if (isAxiosError(error) && [401, 403].includes(error.response?.status ?? 0)) props.recheckAccess();
            return false;
        } finally {
            clearTimeout(timeout);
            if (pending.current === request) pending.current = null;
        }
    }

    return <div className="iw-extension" onKeyDown={event => {
        if (preview && state !== 'closed' && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
            toggleButton.current?.focus();
        }
    }}>
        <button type="button" ref={toggleButton} id={prefix + '-toggle'}
            onClick={() => state === 'closed' ? void check() : close()}
            aria-expanded={state !== 'closed'} aria-controls={prefix + '-panel'}>
            <WorkstationIcon name={preview ? 'stock' : 'time'} size={18}/>{title}
            <WorkstationIcon name={state === 'closed' ? 'right' : 'down'} size={16}/>
        </button>
        <div ref={panel} id={prefix + '-panel'} hidden={state === 'closed'} role="region" aria-labelledby={prefix + '-toggle'}>
            {state === 'loading' && <p role="status">確認本店設定中…</p>}
            {state === 'disabled' && <p role="status">本店未啟用{title}。{!preview && '可用「狀態」篩選到期品項。'}</p>}
            {state === 'failed' && <div role="alert">無法開啟{title}。可繼續查詢庫存。 <button type="button" onClick={() => void check()}>重試</button></div>}
            {!preview && typeof state === 'object' && <SlotBoundary title={title}>
                <ExpiryAssistant page={props.snapshot.page} limit={state.previewLimit}
                    counts={{ expired: props.snapshot.summary.expired, nearExpiry: props.snapshot.summary.nearExpiry }}
                    items={props.snapshot.items.map(({ id, name, sku, expiredQuantity, nearExpiryQuantity, nextExpiryDate, stockUnitLabel }) =>
                        ({ id, name, sku, expiredQuantity, nearExpiryQuantity, nextExpiryDate, stockUnitLabel }))}
                    select={props.select} filter={props.filter} />
            </SlotBoundary>}
            {preview && state === 'preview' && <SlotBoundary title={title}>
                <ReplenishmentPreview observedAt={props.observedAt} revalidate={check} item={{
                    sku: props.row.sku, unit: props.row.stockUnitLabel, quality: props.row.dataQuality,
                    book: props.row.bookQuantity, sellable: props.row.sellableQuantity, reserved: props.row.reservedQuantity,
                    quarantine: props.row.quarantineQuantity, blocked: props.row.blockedQuantity,
                    expired: props.row.expiredQuantity, upcoming: props.row.nearExpiryQuantity, next: props.row.nextExpiryDate,
                    bookState: props.row.bookStockoutState, sellableState: props.row.sellableStockoutState,
                    reasons: [...props.row.reasonCodes],
                }}/>
            </SlotBoundary>}
        </div>
    </div>;
}
