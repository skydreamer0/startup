import { useLayoutEffect, useRef, useState } from 'react';
import {
    actions, deadline, readHistory, readLots, taipeiMinute, type Customer, type Line, type Product, type Revision,
} from '../../api/reservations';
import type { Draft } from '../../api/reservationIntent';
import { CustomerPicker, ProductPicker, ReadState } from './ReservationChoices';
import ReservationReplay from './ReservationReplay';
import { useReservationRead, type Reader } from './useReservationRead';

type Review = { draft: Draft; description: string };
type Editor = { reader: Reader; review: (value: Review) => void };
const local = (instant: string) => taipeiMinute(Date.parse(instant)).replace('T', ' ');
const quantity = (value: string, max: number) => /^[1-9]\d{0,9}$/.test(value) && Number(value) <= max ? Number(value) : 0;

function Quantity({ value, set, max, unit }: { value: string; set: (n: string) => void; max: number; unit: string }) {
    const invalid = !!value && !quantity(value, max);
    return <div>
        <label>數量（{unit}）<input type="text" inputMode="numeric" maxLength={10} value={value}
            aria-invalid={invalid} aria-describedby="rv-quantity-help" onChange={event => set(event.target.value)} /></label>
        <p id="rv-quantity-help" className={invalid ? 'rv-warning' : 'rv-muted'}>請輸入 1 至 {max} 的整數。</p>
    </div>;
}

function Deadline({ value, set, previous }: { value: string; set: (n: string) => void; previous?: string }) {
    const invalid = !!value && !deadline(value, previous);
    return <div>
        <label>保留至（台北時間）<input type="datetime-local" value={value} aria-invalid={invalid}
            aria-describedby="rv-deadline-help" onChange={event => set(event.target.value)} /></label>
        <p id="rv-deadline-help" className={invalid ? 'rv-warning' : 'rv-muted'}>
            {previous ? '須晚於現在及原期限 ' + local(previous) : '須晚於現在。保留期限不會延長批次效期。'}</p>
    </div>;
}

function LocatedStock({ reader, product, customer, review }: Editor & { product: Product; customer?: Customer }) {
    const [selected, select] = useState('');
    const [count, setCount] = useState('');
    const [until, setUntil] = useState('');
    const result = useReservationRead(reader, ['lots', product.productId], signal => readLots(reader.scope, product.productId, signal));
    const data = result.data;
    const lot = data?.items.find(item => item.id === selected);
    const expiresAt = deadline(until), units = quantity(count, lot?.available ?? 0);
    function check() {
        if (!customer || !lot || !units || !expiresAt) return;
        review({ draft: { action: 'RESERVE', customerId: customer.id, productId: product.productId, lot, quantity: units, expiresAt },
            description: customer.label + '，預訂 ' + product.name + '（' + product.sku + '）' + units + ' ' + product.unit
                + '。批號 ' + lot.batchNumber + '，庫位 ' + lot.locationCode + '，效期 ' + lot.expiry + '。保留至 ' + local(expiresAt) + '（台北）。只占用庫存，尚未出庫或收款。' });
    }
    if (!data) return <ReadState {...result} />;
    return <>
        <div className="rv-group">
            <div className="rv-tools"><h3>批次與庫位</h3>
                <button type="button" onClick={() => { select(''); result.reload(); }}>重查庫存</button></div>
            <p className="rv-muted">只列已放行、有庫位且未到期的候選。上限扣除已保留數量，送出時會再核對。</p>
            {data.limited && <p className="rv-warning">只查到前 200 筆餘額，可能還有其他庫位。請勿擅自替換批次。</p>}
            {data.items.length === 0 ? <p role="status">這次查詢沒有可選的批次。</p> :
                <label>指定批次與庫位<select value={selected} onChange={event => { select(event.target.value); setCount(''); }}>
                    <option value="">選取一筆餘額</option>
                    {data.items.map(item => <option value={item.id} key={item.id}>
                        {item.batchNumber} · {item.locationCode} · 效期 {item.expiry} · 上限 {item.available} {product.unit}
                    </option>)}
                </select></label>}
            {lot && <p>批號 {lot.batchNumber} · 庫位 {lot.locationCode} · 效期 {lot.expiry}</p>}
        </div>
        {lot && <div className="rv-group">
            <div className="rv-fields"><Quantity value={count} set={setCount} max={lot.available} unit={product.unit} />
                <Deadline value={until} set={setUntil} /></div>
            {!customer && <p className="rv-muted">請先選取顧客。</p>}
            <button type="button" className="rv-primary" disabled={!customer || !units || !expiresAt} onClick={check}>核對保留</button>
        </div>}
    </>;
}
function Create({ reader, review }: Editor) {
    const [customer, chooseCustomer] = useState<Customer>();
    const [product, chooseProduct] = useState<Product>();
    return <>
        <p className="rv-muted">一次保留一項商品。請向顧客核對身分、商品和取貨時間。</p>
        <CustomerPicker reader={reader} value={customer} choose={chooseCustomer} />
        <ProductPicker reader={reader} value={product} choose={chooseProduct} />
        {product && <LocatedStock key={product.productId} product={product} customer={customer} reader={reader} review={review} />}
    </>;
}

function Change({ line, review }: { line: Line; review: Editor['review'] }) {
    const [action, setAction] = useState<'RENEW' | 'RELEASE' | 'CANCEL' | 'EXPIRE'>(line.due ? 'EXPIRE' : line.stockEligible ? 'RENEW' : 'RELEASE');
    const [count, setCount] = useState('');
    const [until, setUntil] = useState('');
    const expiresAt = deadline(until, line.expiresAt);
    const units = quantity(count, line.remaining);
    const change = () => {
        const remaining = line.remaining + ' ' + line.unit;
        if (action === 'RENEW' && expiresAt && line.stockEligible) review({ draft: { action, line, expiresAt },
            description: '顧客已確認延後取貨。' + remaining + ' 改為保留至 ' + local(expiresAt) + '（台北）。' });
        if (action === 'RELEASE' && units) review({ draft: { action, line, quantity: units },
            description: '顧客調整預訂數量。釋放 ' + units + ' ' + line.unit + '，仍保留 ' + (line.remaining - units) + ' ' + line.unit + '。' });
        if (action === 'CANCEL' || action === 'EXPIRE') review({ draft: { action, line },
            description: (action === 'CANCEL' ? '顧客取消未交部分。' : '保留已逾期。') + '釋放剩餘 ' + remaining + '，保留歸零，已交付的紀錄不變。' });
    };
    return <div className="rv-group">
        {line.due ? <p className="rv-warning">已逾期，仍占用 {line.remaining} {line.unit}。釋放後不會重新啟用失效批次。</p> :
            <label>管理未交數量<select value={action} onChange={event => setAction(event.target.value as typeof action)}>
                {line.stockEligible && <option value="RENEW">延長期限</option>}
                <option value="RELEASE">釋放數量</option>
                <option value="CANCEL">取消餘量</option>
            </select></label>}
        {action === 'RENEW' && <Deadline value={until} set={setUntil} previous={line.expiresAt} />}
        {action === 'RELEASE' && <Quantity value={count} set={setCount} max={line.remaining} unit={line.unit} />}
        <button type="button" onClick={change} disabled={(action === 'RENEW' && !expiresAt) || (action === 'RELEASE' && !units)}>
            核對{actions[action]}</button>
    </div>;
}

function Detail({ reader, line, review, update, active }: Editor & { line: Line; update: boolean; active: boolean }) {
    const [newer, setNewer] = useState<Revision[]>([]);
    const before = newer[newer.length - 1]?.revision;
    const result = useReservationRead(reader, ['history', line.reservationId, line.revision, before],
        signal => readHistory(reader.scope, line, before, signal));
    if (!result.data) return result.failed ? <div className="rv-warning" role="alert">無法核對此版本。請關閉後重新整理清單。</div> :
        <ReadState {...result} />;
    const events = [...newer, ...result.data.events];
    // We walk newest to oldest. Any ACK for a displayed order must be among
    // the already loaded, newer revisions, even at a history page boundary.
    const acknowledged = new Set(events.filter(event => event.action === 'ACK').map(event => event.orderId));
    return <>
        {update && line.remaining > 0 && <Change line={line} review={review} />}
        {active && <ReservationReplay reader={reader} line={line}
            key={JSON.stringify([reader.actor, reader.generation, reader.instance, reader.scope,
                line.reservationId, line.productId, line.batchId, line.stockLocationId, line.revision])} />}
        <div className="rv-group">
            <h3>操作紀錄 <span className="rv-muted">最新在前 · 台北時間</span></h3>
            <ol className="rv-history">
                {events.map(event => <li key={event.revision}>
                    <div className="rv-tools"><strong>{event.action === 'FULFILL' ? 'POS 交付' : actions[event.action]}
                        {event.units > 0 && ' ' + event.units + ' ' + line.unit}</strong>
                        <span className="rv-muted">第 {event.revision} 版 · {local(event.occurredAt)}</span></div>
                    <p>仍保留 {event.remaining} {line.unit} · 已交付 {event.delivered} {line.unit}
                        {event.action === 'RENEW' && ' · 延至 ' + local(event.expiresAt)}</p>
                    {event.orderId && <p className="rv-muted">訂單 {event.orderId}</p>}
                    {event.action === 'FULFILL' && (acknowledged.has(event.orderId) ? <p>已收訖</p> : update ?
                        <button type="button" onClick={() => review({
                            draft: { action: 'ACK', line, orderId: event.orderId! },
                            description: '我已人工核對 ' + local(event.occurredAt) + ' 的交付，確認顧客收到 ' + event.units + ' ' + line.unit
                                + '。訂單 ' + event.orderId + '。只記收訖，不再收款或扣庫。',
                        })}>辦理收訖 · {event.units} {line.unit}</button> : <p>待核對收訖</p>)}
                </li>)}
            </ol>
            {result.data.before && <button type="button" onClick={() => setNewer(events)}>載入較早紀錄</button>}
        </div>
    </>;
}

type Props = {
    line?: Line; reader: Reader; update: boolean; close: () => void;
    busy: boolean; refresh: () => void; submit: (draft: Draft) => Promise<string | undefined>;
};
export default function ReservationDialog({ line, reader, close, busy, submit, update, refresh }: Props) {
    const dialog = useRef<HTMLDialogElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const [review, show] = useState<Review>();
    const [error, setError] = useState('');
    useLayoutEffect(() => {
        const node = dialog.current!;
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        node.showModal?.();
        if (!node.open) node.setAttribute('open', '');
        let frame = 0;
        // On narrow screens a resize (including the on-screen keyboard) can
        // push the focused field below the modal. Never move another control.
        const reveal = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                const target = document.activeElement;
                if (!(target instanceof HTMLElement) || !node.contains(target) || target === node) return;
                const box = target.getBoundingClientRect(), bounds = node.getBoundingClientRect();
                if (box.top < bounds.top + 6 || box.bottom > bounds.bottom - 6)
                    target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            });
        };
        node.addEventListener('focusin', reveal);
        window.addEventListener('resize', reveal);
        return () => {
            node.removeEventListener('focusin', reveal);
            window.removeEventListener('resize', reveal);
            cancelAnimationFrame(frame);
            node.close?.();
            if (opener?.isConnected) opener.focus();
        };
    }, []);
    useLayoutEffect(() => { heading.current?.focus(); }, [review, error]);
    async function confirm() {
        if (!review || busy) return;
        const message = await submit(review.draft);
        if (message) { show(undefined); setError(message); }
    }
    return <dialog ref={dialog} className="rv-dialog" aria-labelledby="rv-title" aria-modal="true"
        onCancel={event => { event.preventDefault(); if (!busy) close(); }}
        onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                if (event.key === 'Enter') event.preventDefault();
                return;
            }
            if (event.key !== 'Tab') return;
            const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled,select:enabled,input:enabled'))
                .filter(node => !node.closest('[hidden]'));
            const active = document.activeElement;
            if (!controls.length) { event.preventDefault(); heading.current?.focus(); return; }
            const first = controls[0], last = controls[controls.length - 1];
            if (!controls.some(node => node === active) || active === (event.shiftKey ? first : last)) {
                event.preventDefault(); (event.shiftKey ? last : first).focus();
            }
        }}>
        <header className="rv-tools">
            <h2 tabIndex={-1} id="rv-title" ref={heading}>{review ? '核對' + actions[review.draft.action] : line ? '保留明細' : '新增預訂保留'}</h2>
            <button type="button" disabled={busy} onClick={close}>關閉</button>
        </header>
        {line && <div className="rv-subject">
            <strong>{line.name} · {line.sku}</strong>
            <p>批號 {line.batchNumber} · 庫位 {line.locationCode} · 效期 {line.batchExpiry}</p>
            {!line.due && line.remaining > 0 && !line.stockEligible && <p className="rv-warning">
                無法確認本批次與庫位可交付。可釋放或取消未交餘量，不可延長期限。已交付的紀錄保留。
            </p>}
            <p>原訂 {line.quantity} · 已交 {line.delivered} · 仍保留 {line.remaining} {line.unit}</p>
            <p>保留至 {local(line.expiresAt)}（台北） · 第 {line.revision} 版</p>
            <p>顧客編號 …{line.customerId.slice(-8)} · 保留編號 {line.reservationId}</p>
        </div>}
        {error && <div role="alert" className="rv-warning">
            <p>{error}</p>
            {line && <button type="button" onClick={refresh}>關閉並重新整理</button>}
        </div>}
        <div hidden={!!review}>
            {line ? <Detail line={line} reader={reader} review={show} update={update && !error} active={!review && !busy && !error} /> :
                <Create reader={reader} review={value => { setError(''); show(value); }} />}
        </div>
        {review && <div className="rv-group">
            <p>{review.description}</p>
            {busy && <p role="status">正在送出，請保留本分頁…</p>}
            <div className="rv-tools">
                <button type="button" disabled={busy} onClick={() => show(undefined)}>返回修改</button>
                <button type="button" disabled={busy} className={review.draft.action === 'CANCEL' ? 'rv-danger' : 'rv-primary'}
                    onClick={() => void confirm()}>{review.draft.action === 'ACK' ? '確認收訖' : '確認' + actions[review.draft.action]}</button>
            </div>
        </div>}
    </dialog>;
}
