import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useAuth } from '../../hooks/authContext';
import { currentAuthGeneration, subscribeAuthGeneration } from '../../api/authSession';
import { getInventoryOverview, type InventoryOverview, type InventoryRisk } from '../../api/inventoryOverview';
import { WorkstationIcon, type WorkstationIconName } from '../../components/WorkstationIcon';
import ProductBatchesView from './ProductBatchesView';
import { InventoryDetails, quantity, statusText } from './InventoryWorkbenchDetails';
import './InventoryWorkbench.css';
import { InventoryExtensionSlot } from './InventoryExtensionSlot';

const filters: [InventoryRisk,string][] = [['all','全部'],['reorder','待補貨'],['sellable-zero','可售缺貨'],['book-zero','帳面缺貨'],['near-expiry','30 天內到期'],['expired','到期當天及已過期'],['restricted','隔離／封鎖'],['review','待核對']];
const cards: [InventoryRisk,keyof InventoryOverview['summary'],string,WorkstationIconName][] = [
    ['reorder','reorder','待補貨','list'],['sellable-zero','sellableZero','可售缺貨','stock'],
    ['near-expiry','nearExpiry','30 天內到期','time'],['restricted','restricted','隔離／封鎖','lock'],['review','review','待核對','warning'],
];
export default function InventoryWorkbench() {
    const { user, loading, hasPermission } = useAuth();
    const generation = useSyncExternalStore(subscribeAuthGeneration,currentAuthGeneration);
    const allowed = !!user && !loading && hasPermission('read:products');
    const [params,setParams] = useSearchParams();
    const q=params.get('q')??'', categoryId=params.get('categoryId')??'';
    const risk=filters.find(([key])=>key===params.get('risk'))?.[0]??'all';
    const n=Number(params.get('page')); const page=Number.isSafeInteger(n)&&n>0?n:1;
    const item=params.get('item'), batch=params.get('productId');
    const [draft,setDraft]=useState(q);
    const composing=useRef(false), focusReturn=useRef<string|null>(null);
    const extensionOpener = useRef<HTMLButtonElement | null>(null);
    const riskFilter = useRef<HTMLSelectElement>(null);
    useEffect(()=>setDraft(q),[q]);
    function change(values:Record<string,string|null>,replace=false) {
        const next=new URLSearchParams(params);
        for(const [k,v] of Object.entries(values)) { if(v)next.set(k,v);else next.delete(k); }
        setParams(next,{replace});
    }
    function filter(values:Record<string,string|null>) {
        // A new filter supersedes the pending return to the previous detail opener.
        focusReturn.current = null;
        extensionOpener.current = null;
        change({ page:null,item:null,productId:null,...values });
    }
    const query=useQuery({queryKey:['inventory-overview',user?.id,generation,{q,categoryId,risk,page}],
        queryFn:({signal})=>getInventoryOverview({q,categoryId,risk,page,limit:25},signal),
        enabled:allowed&&!batch,retry:false,staleTime:0,gcTime:0,placeholderData:()=>undefined});
    const { refetch }=query;
    // Ask the server for a fresh snapshot at the next Taipei day boundary; never
    // recalculate a batch's eligibility or convert a business date in the browser.
    useEffect(()=>{
        if(!allowed || batch) return;
        let timer: ReturnType<typeof setTimeout>;
        function schedule(){const day=86400000, taipeiOffset=8*3600000;timer=setTimeout(()=>{
            void refetch();schedule();
        },day-((Date.now()+taipeiOffset)%day)+20);}
        schedule();return ()=>clearTimeout(timer);
    },[allowed,batch,refetch]);
    const data=allowed && query.isSuccess && query.fetchStatus==='idle' ? query.data : undefined;
    const pages=data?Math.max(1,Math.ceil(data.total/data.limit)):null;
    const recovering=!!pages&&page>pages;
    useEffect(()=>{
        if (recovering && pages) setParams(prev=>{const next=new URLSearchParams(prev);next.set('page',String(pages));next.delete('item');return next;},{replace:true});
    },[recovering,pages,setParams]);
    const valid=data&&!recovering?data:undefined;
    const selected=valid?.items.find(row=>row.id===item);
    // A fast refetch can return equal fields without ever painting the loading state.
    const snapshotKey=JSON.stringify([user?.id,generation,valid?.storeId,q,categoryId,risk,page,valid?.observedAt,query.dataUpdatedAt]);
    useEffect(()=>{
        if (!batch && !selected && valid && focusReturn.current) {
            const opener = extensionOpener.current;
            (opener?.isConnected ? opener : document.getElementById('iw-item-'+focusReturn.current)??document.getElementById('iw-title'))?.focus();
            extensionOpener.current = null;
            focusReturn.current=null;
        }
    },[batch,selected,valid]);
    const status=isAxiosError(query.error)?query.error.response?.status:undefined;
    if (batch && allowed) return <ProductBatchesView productId={batch} onBack={()=>{focusReturn.current=batch;change({productId:null});}}/>;
    const denied=!loading && (!allowed||status===403);
    const error=query.isError||query.fetchStatus==='paused';
    return <section className="iw" aria-labelledby="iw-title">
        <header className="iw-head"><div><small>INVENTORY / WORKBENCH</small><h1 id="iw-title" tabIndex={-1}>門市庫存工作台</h1>
            <p>先找需要處理的品項，再查批次與庫位。</p></div>
            {allowed&&<Link className="iw-ghost" to="/inventory">商品主檔與管理 <WorkstationIcon name="arrow" size={16}/></Link>}</header>
        {loading?<p role="status" className="iw-notice">正在確認門市權限…</p>:denied?
            <div role="alert" className="iw-notice">權限不足，無法讀取本店庫存。{allowed && <button type="button" onClick={()=>void query.refetch()}>重新確認權限</button>}</div>:<>
        <div className="iw-cards" aria-label="符合搜尋與分類的品項統計">
            {cards.map(([key,field,label,icon])=><button key={key} type="button" onClick={()=>filter({risk:risk===key?null:key})}
                disabled={!valid||valid.summary[field]===null} aria-pressed={risk===key}>
                <span><WorkstationIcon name={icon} size={17}/>{label}</span>
                <strong>{valid?.summary[field]==null ? '未確認' : valid.summary[field]?.toLocaleString('zh-TW')}</strong>
            </button>)}
        </div>
        <p className="iw-note">統計為符合搜尋及分類的品項數，不限本頁；同品可有多種風險。補貨門檻未確認時，不判定待補貨。</p>
        <form className="iw-filters" onSubmit={e=>{e.preventDefault();if(!composing.current)filter({q:draft.trim()});}}>
            <label>品名或 SKU<input type="search" value={draft} maxLength={100} onChange={e=>setDraft(e.target.value)}
                onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}}
                onKeyDown={e=>{if(e.key==='Enter'&&(e.nativeEvent.isComposing||e.nativeEvent.keyCode===229||composing.current))e.preventDefault();}}/></label>
            <label>分類<select aria-label="分類" value={categoryId} onChange={e=>filter({categoryId:e.target.value})}>
                <option value="">全部分類</option>{categoryId&&!valid?.categories.some(c=>c.id===categoryId)&&<option value={categoryId}>已選分類</option>}
                {valid?.categories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
            <label>狀態<select ref={riskFilter} aria-label="狀態" value={risk} onChange={e=>filter({risk:e.target.value==='all'?null:e.target.value})}>
                {filters.map(([key,label])=><option key={key} value={key} disabled={key==='reorder'&&valid?.summary.reorder===null}>{label}</option>)}</select></label>
            <button type="submit">搜尋</button>
        </form>
        {error?<div role="alert" className="iw-notice">庫存查詢失敗{status?'（HTTP '+status+'）':'，請確認連線'}。不能判定缺貨。 <button onClick={()=>void query.refetch()}>重新查詢</button></div>
            :!valid?<p role="status" className="iw-notice">正在讀取門市庫存…</p>:<>
        <InventoryExtensionSlot key={snapshotKey}
            snapshot={valid} recheckAccess={() => void query.refetch()}
            select={(id, opener) => { extensionOpener.current = opener; focusReturn.current = id; change({ item: id }); }}
            filter={status => { riskFilter.current?.focus(); filter({ risk: status }); }} />
        <div className="iw-caption"><h2>門市品項 <span>{valid.total.toLocaleString('zh-TW')}</span></h2>
            <span>台北 {new Intl.DateTimeFormat('zh-TW',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',timeZone:'Asia/Taipei'}).format(new Date(valid.observedAt))} 更新</span></div>
        <div className={'iw-split'+(selected?' iw-open':'')}><div>
        {valid.items.length===0?<p role="status" className="iw-notice">沒有符合條件的品項。</p>:
        <table className="iw-table" role="table"><caption className="iw-sr">本店商品庫存，數字為門市快照</caption><thead role="rowgroup"><tr role="row">{['商品','帳面','可售','狀態','隔離','最近效期','庫位'].map((label,i)=><th role="columnheader" key={label} scope="col" className={i>=4?'iw-extra':''}>{label}</th>)}</tr></thead>
            <tbody role="rowgroup">{valid.items.map(row=><tr key={row.id} role="row" data-selected={row.id===selected?.id}>
                <td role="cell"><button type="button" id={'iw-item-'+row.id} className="iw-product" onClick={()=>{extensionOpener.current=null;focusReturn.current=row.id;change({item:row.id});}}><strong>{row.name}</strong><span>{row.sku} · {row.categoryName??'分類未確認'}{row.strength?' · '+row.strength:''}</span></button></td>
                <td role="cell" data-label="帳面">{quantity(row.bookQuantity,row.stockUnitLabel)}</td><td role="cell" data-label="可售">{quantity(row.sellableQuantity,row.stockUnitLabel)}</td>
                <td role="cell" data-label="狀態"><span className={'iw-state '+(row.dataQuality==='mismatch'||row.sellableStockoutState==='zero'?'iw-flag':'')}>{statusText(row)}</span><small className="iw-signals">{[
                    row.reasonCodes.includes('QUARANTINED')?'隔離':null,row.reasonCodes.includes('BLOCKED')?'封鎖':null,
                    row.reasonCodes.includes('NEAR_EXPIRY')?'近效期':null,row.reasonCodes.includes('EXPIRY_DAY_OR_PAST')?'已到期':null
                ].filter(Boolean).join(' · ')}</small></td>
                <td role="cell" data-label="隔離" className="iw-extra">{quantity(row.quarantineQuantity,row.stockUnitLabel)}</td>
                <td role="cell" data-label="最近效期" className="iw-extra">{row.nextExpiryDate??'未確認'}</td>
                <td role="cell" data-label="庫位" className="iw-extra">{row.locations.map(l=>l.code).join('、')||'未確認'}{row.locationCount>row.locations.length?' 等 '+row.locationCount+' 處':''}</td>
            </tr>)}</tbody></table>}
        <nav className="iw-pages" aria-label="庫存清單分頁"><button type="button" disabled={page<=1} onClick={()=>change({page:String(page-1),item:null})}>上一頁</button>
            <span>第 {page} / {pages} 頁</span><button type="button" disabled={!pages||page>=pages} onClick={()=>change({page:String(page+1),item:null})}>下一頁</button></nav></div>
        {selected&&<InventoryDetails row={selected} close={()=>change({item:null})} batches={()=>change({productId:selected.id})}>
            <InventoryExtensionSlot key={JSON.stringify([snapshotKey,selected])}
                storeId={valid.storeId} observedAt={valid.observedAt} row={selected}
                recheckAccess={() => void query.refetch()} />
        </InventoryDetails>}</div>
        </>}</>}
    </section>;
}
