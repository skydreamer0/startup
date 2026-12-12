import { useState } from 'react';
import { readCustomers, readProducts, type Customer, type Product } from '../../api/reservations';
import { useReservationRead, type Reader } from './useReservationRead';

type Paging = { page: number; more: boolean; go: (page: number) => void };
export function Pager({ page, more, go }: Paging) {
    if (page === 1 && !more) return null;
    return <div className="rv-tools rv-pages">
        <button type="button" disabled={page === 1} onClick={() => go(page - 1)}>上一頁</button>
        <span>第 {page} 頁</span>
        <button type="button" disabled={!more} onClick={() => go(page + 1)}>下一頁</button>
    </div>;
}

export function ReadState({ failed, reload }: { failed: boolean; reload: () => void }) {
    return failed ? <div className="rv-warning" role="alert">無法讀取，請檢查連線及資料。
        <button type="button" onClick={reload}>重新讀取</button></div> : <p role="status">正在核對資料…</p>;
}

export function CustomerPicker({ reader, value, choose }: {
    reader: Reader; value?: Customer; choose: (customer?: Customer) => void;
}) {
    const [page, go] = useState(1);
    const result = useReservationRead(reader, ['customers', page], signal => readCustomers(reader.scope, page, signal));
    const data = result.data;
    if (!data) return <ReadState {...result} />;
    return <div className="rv-group">
        {data.items.length === 0 ? <p>本頁沒有可選的已登錄顧客。</p> :
            <label>顧客<select value={value?.id ?? ''} onChange={event => choose(data.items.find(row => row.id === event.target.value))}>
                <option value="">選取已核對的顧客</option>
                {data.items.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
            </select></label>}
        {value && <p className="rv-muted">{value.label}</p>}
        <Pager page={page} more={data.more} go={n => { choose(); go(n); }} />
    </div>;
}

export function ProductPicker({ reader, value, choose }: {
    reader: Reader; value?: Product; choose: (product?: Product) => void;
}) {
    const [term, setTerm] = useState('');
    const [search, setSearch] = useState<string>();
    const [page, go] = useState(1);
    const result = useReservationRead(reader, ['products', page, search],
        signal => readProducts(reader.scope, page, search ?? '', signal), search !== undefined);
    const data = result.data;
    const find = () => {
        choose(); go(1); setSearch(term.trim());
        if (search === term.trim() && page === 1) result.reload();
    };
    return <div className="rv-group">
        <div className="rv-tools rv-search">
            <label>品名或 SKU<input type="search" maxLength={120} value={term} onChange={event => setTerm(event.target.value)}
                onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                        event.preventDefault(); find();
                    }
                }} /></label>
            <button type="button" onClick={find}>找商品</button>
        </div>
        {search !== undefined && (!data ? <ReadState {...result} /> : <>
            {!data.items.length ? <p role="status">找不到符合的商品。</p> :
                <label>選擇商品<select value={value?.productId ?? ''} onChange={event => choose(data.items.find(row => row.productId === event.target.value))}>
                    <option value="">選擇商品與基本單位</option>
                    {data.items.map(row => <option key={row.productId} value={row.productId}>{row.sku} · {row.name}（{row.unit}）</option>)}
                </select></label>}
            <Pager page={page} more={data.more} go={n => { choose(); go(n); }} />
        </>)}
        {value && <p className="rv-muted">{value.name} · {value.sku} · {value.unit}</p>}
    </div>;
}
