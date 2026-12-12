import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { currentAuthGeneration, subscribeAuthGeneration } from '../../api/authSession';
import { readIntent, recoverReservation, submitReservation, type Draft, type Result } from '../../api/reservationIntent';
import { AccessChanged, actions, readQueue, scopeId, taipeiMinute, type Line, type Product, type Queue, type State } from '../../api/reservations';
import { WorkstationIcon } from '../../components/WorkstationIcon';
import { useAuth } from '../../hooks/authContext';
import { Pager, ProductPicker, ReadState } from './ReservationChoices';
import ReservationDialog from './ReservationDialog';
import { useReservationRead, type Reader, type Session } from './useReservationRead';

function QueueActions({ queue, reader, refresh }: {
    queue: Queue; reader: Reader; refresh: (message: string) => void;
}) {
    const { hasPermission } = useAuth();
    const cache = useQueryClient();
    const [dialog, setDialog] = useState<'create' | Line>();
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    const flight = useRef<AbortController | null>(null);
    useEffect(() => () => flight.current?.abort(), []);
    const pending = readIntent(reader.scope);
    const canCreate = queue.observedAt !== undefined && queue.canCreate && hasPermission('create:orders') && hasPermission('read:crm');
    const canUpdate = queue.canUpdate && hasPermission('update:orders');
    const recoverable = pending && pending !== 'invalid' && !pending.conflict &&
        (pending.body.receipt.action === 'RESERVE' ? queue.canCreate && hasPermission('create:orders') : canUpdate);
    async function run(draft?: Draft): Promise<string | undefined> {
        if (flight.current || (draft && pending) || (!draft && !recoverable)) return;
        const controller = new AbortController();
        flight.current = controller;
        setBusy(true);
        setNotice('');
        try {
            let result: Result;
            if (draft) result = await submitReservation(reader.scope, draft, controller.signal, reader.current);
            else if (pending && pending !== 'invalid')
                result = await recoverReservation(reader.scope, pending, controller.signal, reader.current);
            else return;
            if (controller.signal.aborted) return;
            if (result.kind === 'denied' || !reader.current()) { reader.deny(); return; }
            if (result.kind === 'rejected') {
                if (draft?.action === 'RESERVE') void cache.invalidateQueries({
                    queryKey: ['reservation-admin', reader.actor, reader.generation, reader.instance, reader.scope, 'lots', draft.productId],
                });
                return '未完成變更。' + result.message;
            }
            setDialog(undefined);
            if (result.kind === 'done') {
                const row = result.receipt;
                refresh((draft ? '已完成' : '已查回') + actions[row.action] + ' · 保留編號 …' + row.reservationId.slice(-8)
                    + ' · 第 ' + row.revision + ' 版。清單以最新查詢為準。');
            } else if (result.kind === 'storage') setNotice('無法安全保存或驗證原命令。請先核對本分頁的儲存狀態。');
            else if (!draft && result.kind === 'unknown') setNotice('仍未確認。請保留本分頁，稍後再查原命令。');
        } finally {
            if (!controller.signal.aborted) {
                flight.current = null;
                setBusy(false);
            }
        }
    }

    return <>
        {notice && <p role="alert" className="rv-warning">{notice}</p>}
        {pending && <div className="rv-warning" role="alert">
            {pending === 'invalid' ? <p>原命令無法讀取。已停止送出，請保留本分頁並洽管理者。</p> : <>
                <strong>{actions[pending.body.receipt.action]} · {pending.conflict ? '原命令衝突' : '結果尚未確認'}</strong>
                <p>命令編號 {pending.body.commandId}</p>
                <p>請保留本分頁，勿另建保留或重送。{pending.conflict ? '請交由管理者核對原始紀錄。'
                    : recoverable ? '查回只會核對原命令。' : '需原操作權限才能查回。'}</p>
                {recoverable && <button type="button" disabled={busy} onClick={() => void run()}>{busy ? '正在查回…' : '查回原命令'}</button>}
            </>}
        </div>}
        <div className="rv-tools rv-caption">
            <span className="rv-muted">本頁 {queue.items.length} 筆 · 時間為台北時間</span>
            {canCreate && <button type="button" className="rv-primary" disabled={!!pending || busy} onClick={() => setDialog('create')}>
                <WorkstationIcon name="plus" size={18} />新增保留</button>}
        </div>
        {!queue.observedAt ? <p className="rv-warning">舊版清單未提供庫位有效性，暫停新增、續期與交付。既有保留仍可查回或釋放。</p> :
            <p className="rv-muted">查詢於 {taipeiMinute(Date.parse(queue.observedAt)).replace('T', ' ')}。送出前會再核對。</p>}
        {queue.observedAt && !canCreate && <p className="rv-muted">新增需已啟用的門市過帳、建立訂單及讀取顧客權限。</p>}
        {queue.items.length === 0 ? <p className="rv-empty" role="status">本頁沒有符合條件的保留紀錄。</p> :
            <ul className="rv-list" aria-label="保留清單">
                {queue.items.map(line => <li key={line.reservationId}>
                    <div className="rv-identity">
                        <strong>{line.name}</strong>
                        <p className="rv-muted">{line.sku} · 顧客 …{line.customerId.slice(-8)}</p>
                        <p className="rv-muted">保留 …{line.reservationId.slice(-8)} · 第 {line.revision} 版</p>
                    </div>
                    <div><p>批號 {line.batchNumber}</p><p>庫位 {line.locationCode}</p><p className="rv-muted">效期 {line.batchExpiry}</p></div>
                    <dl className="rv-numbers">
                        <div><dt>原訂</dt><dd>{line.quantity}</dd></div>
                        <div><dt>已交</dt><dd>{line.delivered}</dd></div>
                        <div><dt>保留</dt><dd>{line.remaining}</dd></div>
                        <div className="rv-unit"><dt>單位</dt><dd>{line.unit}</dd></div>
                    </dl>
                    <div className="rv-status">
                        <strong className={line.due ? 'rv-due' : ''}>{line.due ? '已逾期，待釋放' :
                            line.remaining === 0 ? line.quantity === line.delivered ? '已全數交付' : '已無保留餘量' :
                                line.delivered ? '部分交付' : '保留中'}</strong>
                        {line.stockEligible === false && !line.due && line.remaining > 0 &&
                            <p className="rv-due">暫停交付，請核對批次、庫位及占用。</p>}
                        <p>保留至<br />{taipeiMinute(Date.parse(line.expiresAt)).replace('T', ' ')}</p>
                    </div>
                    <button type="button" disabled={busy} onClick={() => setDialog(line)}>明細<span className="rv-sr"> · 保留 {line.reservationId.slice(-8)}</span>
                        <WorkstationIcon name="right" size={15} /></button>
                </li>)}
            </ul>}
        {dialog && <ReservationDialog reader={reader} line={dialog === 'create' ? undefined : dialog}
            update={canUpdate && !pending} busy={busy} refresh={() => { setDialog(undefined); refresh(''); }} close={() => { if (!flight.current) setDialog(undefined); }} submit={run} />}
    </>;
}

function Reservations({ actor, generation }: { actor: string; generation: number }) {
    const instance = useId();
    const cache = useQueryClient();
    const [denied, deny] = useState(false);
    const [sessionToken] = useState(() => localStorage.getItem('accessToken'));
    const [state, setState] = useState<State>('open');
    const [product, setProduct] = useState<Product>();
    const [pages, setPages] = useState<string[]>([]);
    const [notice, setNotice] = useState('');
    const owner = useRef<string | null>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const session: Session = {
        generation, actor, instance,
        current: () => !denied && generation === currentAuthGeneration() && sessionToken === localStorage.getItem('accessToken'),
        deny: () => deny(true),
    };
    useEffect(() => {
        const changed = (event: StorageEvent) => {
            if (event.storageArea === localStorage && (!event.key || event.key === 'accessToken' || event.key === 'refreshToken')) deny(true);
        };
        window.addEventListener('storage', changed);
        return () => window.removeEventListener('storage', changed);
    }, []);
    const filter = { state, productId: product?.productId, after: pages[pages.length - 1] };
    const result = useReservationRead(session, ['queue', filter], async signal => {
        const data = await readQueue(actor, filter, signal);
        if (!signal.aborted) {
            const next = scopeId(data.scope);
            if (owner.current && owner.current !== next) throw new AccessChanged();
            owner.current = next;
        }
        return data;
    }, !denied);
    const queue = result.data;
    function refresh(message = '') {
        setNotice(message);
        if (message) {
            for (const root of ['inventory-overview', 'operations-workspace'])
                void cache.invalidateQueries({ queryKey: [root, actor] });
            heading.current?.focus();
        }
        result.reload();
    }
    function choose(next?: Product) {
        setProduct(next); setPages([]); setNotice('');
    }
    if (denied) return <div className="rv-warning" role="alert">
        <p>權限不足或登入身分已變更。已隱藏資料，請勿重送待核命令。</p>
        <button type="button" onClick={() => window.location.reload()}>重新確認權限</button>
    </div>;
    const reader = queue && { ...session, scope: queue.scope };
    return <>
        <header>
            <h1 tabIndex={-1} ref={heading}>預訂保留</h1>
            <p className="rv-muted">保留只占用指定批次與庫位。交付和收款請在 POS 辦理，收訖從明細確認。</p>
        </header>
        {notice && <p role="status" className="rv-success">{notice}</p>}
        <div className="rv-tools rv-controls">
            <label>顯示範圍<select value={state} onChange={event => { setState(event.target.value as State); setPages([]); setNotice(''); }}>
                <option value="open">仍占用（含逾期）</option>
                <option value="due">逾期待釋放</option>
                <option value="all">全部（含已交付）</option>
            </select></label>
            {reader && <details><summary>篩選商品</summary>
                <ProductPicker reader={reader} value={product} choose={choose} /></details>}
            <button type="button" onClick={() => refresh()}>重新整理</button>
        </div>
        {product && <p className="rv-tools">只看 {product.name}（{product.sku}）<button type="button" onClick={() => choose()}>清除商品</button></p>}
        {queue && reader ? <>
            <QueueActions reader={reader} queue={queue} refresh={refresh} />
            <Pager page={pages.length + 1} more={!!queue.after} go={n => {
                setPages(n > pages.length + 1 && queue.after ? [...pages, queue.after] : pages.slice(0, -1)); heading.current?.focus();
            }} />
        </> : <ReadState {...result} />}
    </>;
}

export default function ReservationPage() {
    const { user, loading, hasPermission } = useAuth();
    const generation = useSyncExternalStore(subscribeAuthGeneration, currentAuthGeneration);
    const screen = useRef<HTMLElement>(null);
    useEffect(() => {
        let frame = 0;
        function reveal() {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                const target = document.activeElement;
                if (!(target instanceof HTMLElement) || !screen.current?.contains(target)
                    || target.closest('dialog') || !target.matches('input,select,button,summary')) return;
                const box = target.getBoundingClientRect();
                if (box.top < 6 || box.bottom > innerHeight - 6) target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            });
        }
        window.addEventListener('resize', reveal);
        return () => { cancelAnimationFrame(frame); window.removeEventListener('resize', reveal); };
    }, []);
    return <section ref={screen} className="rv" aria-label="預訂保留">
        {loading ? <p role="status">正在確認權限…</p> : !user || !hasPermission('read:products') || !hasPermission('read:orders')
            ? <p className="rv-warning" role="alert">需要查閱訂單及商品的權限。</p>
            : <Reservations key={user.id + ':' + generation} actor={user.id} generation={generation} />}
    </section>;
}
