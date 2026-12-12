import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../hooks/authContext';
import type { User } from '../../hooks/authContext';
import { inventoryApi } from '../../api/inventory';
import { receivingDraftsApi, isDraftId, draftPayload, restoreDraft, payloadKey } from '../../api/receivingDrafts';
import type { SavedReceivingDraft, ReceivingDraftList } from '../../api/receivingDrafts';
import { createDraft } from '../../domain/receiptDraft';
import { createReceiptWorkspace } from '../../domain/receiptDraftWorkspace';
import type { OpenWorkspace, WorkspaceCommand } from '../../domain/receiptDraftWorkspace';
import ReceiptDraftEditor from './ReceiptDraftEditor';
import ReceiptOriginals from './ReceiptOriginals';
import {reviewedDraftPatch, type DraftHandoff} from '../../domain/reviewedOriginalHandoff';
import ReceiptDraftHistory from './ReceiptDraftHistory';
import type { ReceiptProductOption } from './ReceiptDraftEditor';

const sessions = new WeakMap<User, number>();
let sessionSequence = 0;
function sessionKey(user: User) {
  let value = sessions.get(user);
  if (value === undefined) { value = ++sessionSequence; sessions.set(user, value); }
  return value;
}
function status(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('response' in error)) return;
  const response = error.response;
  return typeof response === 'object' && response !== null && 'status' in response && typeof response.status === 'number' ? response.status : undefined;
}
export default function ReceivingDraftPage() {
  const { user, loading, hasPermission } = useAuth();
  if (loading) return <p role="status">確認登入中…</p>;
  if (!user || !hasPermission('read:products')) return <p role="alert">無權限讀取收貨草稿。</p>;
  // A new authenticated profile is a new owner generation, including same-user re-login.
  const canReadCost = hasPermission('create:products') || hasPermission('update:products') || hasPermission('read:reports');
  return <ReceivingSession key={JSON.stringify([sessionKey(user), canReadCost, user.permissions])} canReadCost={canReadCost} ownerId={user.id} canOperate={hasPermission('update:products') || hasPermission('create:products')} editable={hasPermission('create:products')} />;
}

function ReceivingSession({ ownerId, editable, canOperate, canReadCost }: { ownerId: string; canReadCost: boolean; editable: boolean; canOperate: boolean }) {
  const [params, setParams] = useSearchParams();
  const selectedId = params.get('draft');
  const [page, setPage] = useState(1);
  const [list, setList] = useState<ReceivingDraftList | null>(null);
  const [listError, setListError] = useState('');
  const [listLoading, setListLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [openRetry, setOpenRetry] = useState(0);
  const [view, setView] = useState<OpenWorkspace | null>(null);
  const workspace = useRef(createReceiptWorkspace());
  const [title, setTitle] = useState('人工收貨草稿');
  const [serverRevision, setServerRevision] = useState(0);
  const [savedJson, setSavedJson] = useState('');
  const [pending, setPending] = useState(false);
  const writing = useRef(false);
  const [uncertain, setUncertain] = useState(false);
  const [message, setMessage] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [remote, setRemote] = useState<SavedReceivingDraft | null>(null);
  const generation = useRef(0);
  const allowNavigation = useRef(false);
  const newDraftId = useRef<string | null>(null);
  const savedUrl = useRef<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const live = useRef(true);
  const [products, setProducts] = useState<ReceiptProductOption[]>([]);
  const [productPage, setProductPage] = useState(1);
  const [productTotal, setProductTotal] = useState(0);
  const [productState, setProductState] = useState<'loading' | 'ready' | 'error'>('loading');
  const payload = view ? draftPayload(title, view.draft) : null;
  const dirty = !!payload && payloadKey(payload) !== savedJson;
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (allowNavigation.current) { allowNavigation.current = false; return false; }
    return !blocked && (dirty || pending || uncertain) && (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search);
  });
  const deny = useCallback(() => { setBlocked(true); setView(null); setRemote(null); }, []);
  const scope = list ? { tenantId: list.tenantId, actorId: ownerId } : null;

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; generation.current++; workspace.current.close(workspace.current.getSnapshot()); };
  }, []);
  useEffect(() => {
    if (!dirty && !pending && !uncertain) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, pending, uncertain]);
  useEffect(() => {
    const controller = new AbortController();
    setListLoading(true); setListError('');
    receivingDraftsApi.list(page, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.ownerId !== ownerId || !result.tenantId || !Array.isArray(result.data)) throw { response: { status: 403 } };
      setList(result); setListLoading(false);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setListLoading(false);
      if ([401, 403].includes(status(error) ?? 0)) { setBlocked(true); setView(null); setRemote(null); }
      setListError('草稿清單讀取失敗，沒有顯示成空清單。');
    });
    return () => controller.abort();
  }, [ownerId, page, retry]);
  useEffect(() => {
    const controller = new AbortController(); setProductState('loading');
    inventoryApi.getProducts({ page: String(productPage) }, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setProducts(data.data); setProductTotal(data.total); setProductState('ready');
    }).catch(error => { if (!controller.signal.aborted) { setProducts([]); setProductState('error'); if ([401, 403].includes(status(error) ?? 0)) { setBlocked(true); setView(null); setRemote(null); } } });
    return () => controller.abort();
  }, [productPage, retry]);
  useEffect(() => {
    if (selectedId && savedUrl.current === selectedId && !blocked) { savedUrl.current = null; return; }
    const current = ++generation.current;
    setDiscarding(false); setPending(false);
    setView(null); setRemote(null); setUncertain(false); setMessage('');
    workspace.current.close(workspace.current.getSnapshot());
    if (!selectedId || !list || blocked) return;
    const rawId = selectedId.startsWith('new-') ? selectedId.slice(4) : selectedId;
    if (!isDraftId(rawId)) { setMessage('草稿連結格式無效，請回到清單重新選取。'); return; }
    if (selectedId.startsWith('new-')) {
      // A restored tab may still have its pre-save URL after the server committed.
      // Only the current session's explicit New action can initialize a blank draft.
      if (rawId !== newDraftId.current) {
        setParams({ draft: rawId }, { replace: true });
        return;
      }
      newDraftId.current = null;
      setView(workspace.current.open(workspace.current.getSnapshot(), { tenantId: list.tenantId, actorId: ownerId }, createDraft(rawId)));
      setTitle('人工收貨草稿'); setServerRevision(0); setSavedJson(''); setPending(false);
      return;
    }
    const controller = new AbortController();
    setPending(true);
    receivingDraftsApi.get(selectedId, controller.signal, canReadCost).then(result => {
      if (controller.signal.aborted || current !== generation.current) return;
      if (result.ownerId !== ownerId || result.tenantId !== list.tenantId) throw { response: { status: 403 } };
      const opened = workspace.current.open(workspace.current.getSnapshot(), { tenantId: result.tenantId, actorId: ownerId }, restoreDraft(result));
      setView(opened); setTitle(result.payload.title); setServerRevision(result.revision); setSavedJson(payloadKey(result.payload));
    }).catch(error => {
      if (controller.signal.aborted || current !== generation.current) return;
      if ([401, 403].includes(status(error) ?? 0)) setBlocked(true);
      setMessage('草稿讀取失敗，請重試或回到清單；沒有建立替代草稿。');
    }).finally(() => { if (!controller.signal.aborted && current === generation.current) setPending(false); });
    return () => controller.abort();
  // List page reloads must not erase unsaved work. Only its authenticated scope controls opening.
  }, [selectedId, list?.tenantId, ownerId, blocked, openRetry, canReadCost]);

  function install(result: SavedReceivingDraft) {
    if (!scope || result.ownerId !== ownerId || result.tenantId !== scope.tenantId) throw { response: { status: 403 } };
    setView(workspace.current.open(workspace.current.getSnapshot(), scope, restoreDraft(result)));
    setTitle(result.payload.title); setServerRevision(result.revision); setSavedJson(payloadKey(result.payload));
    if (selectedId !== result.id) { savedUrl.current = result.id; allowNavigation.current = true; setParams({ draft: result.id }, { replace: true }); }
    setRetry(value => value + 1);
  }
  function fresh() {
    if (!scope || blocked || pending || dirty || !editable) return;
    newDraftId.current = crypto.randomUUID();
    setParams({ draft: 'new-' + newDraftId.current });
  }
  function dispatch(command: WorkspaceCommand) {
    if (!view || !editable || pending || uncertain || blocked) return;
    try { setView(workspace.current.dispatch(view, command)); setMessage(''); }
    catch { setMessage('草稿版本已變更，沒有套用過期操作。'); }
  }
  const handoff: DraftHandoff | undefined = view && editable && !dirty && !remote && !uncertain && !pending && !blocked && scope ? {
    lines:view.draft.lines,
    apply:(lineId,binding,notes,checked)=>{
      if(!live.current||writing.current||workspace.current.getSnapshot()!==view||binding.draftId!==view.draft.id||binding.revision!==serverRevision)return;
      const line=view.draft.lines.find(row=>row.id===lineId);
      if(!line)return;
      try{
        const patch=reviewedDraftPatch(line,binding,notes,checked);
        setView(workspace.current.dispatch(view,{type:'update',lineId,patch}));
        setMessage('已帶入人工核對值，尚未保存或入庫。請選取商品、核對單位與實到數量後保存。');
      }catch{setMessage('草稿或核對內容已變更，沒有帶入。');}
    },
  } : undefined;
  async function save() {
    if (!view || !payload || !editable || pending || writing.current || uncertain || blocked || !dirty) return;
    const current = generation.current;
    writing.current = true; setPending(true); setMessage('保存中，請等待確認…');
    try {
      const result = await receivingDraftsApi.save(view.draft.id, serverRevision, payload);
      if (!live.current || current !== generation.current) return;
      install(result); setMessage('草稿已保存，尚未入庫。');
      // Keep this owner in place; the URL enables reopening the saved record after reload.

    } catch (error) {
      if (!live.current || current !== generation.current) return;
      if ([401, 403].includes(status(error) ?? 0)) { setBlocked(true); setView(null); setRemote(null); }
      else { setUncertain(true); setMessage('保存未確認或版本衝突。草稿保留，請先查回伺服器版本，禁止直接重送。'); }
    } finally { writing.current = false; if (live.current && current === generation.current) setPending(false); }
  }
  async function recover() {
    if (!view || pending || blocked) return;
    const current = generation.current; setPending(true); setRemote(null);
    try {
      const result = await receivingDraftsApi.get(view.draft.id, new AbortController().signal, canReadCost);
      if (!live.current || current !== generation.current) return;
      if (!scope || result.ownerId !== ownerId || result.tenantId !== scope.tenantId) throw { response: { status: 403 } };
      if (payloadKey(result.payload) === payloadKey(draftPayload(title, view.draft))) {
        install(result); setUncertain(false); setMessage('查回內容與本次草稿完全一致，已確認保存，沒有再次送出。');
      } else { setRemote(result); setMessage('伺服器內容不同，尚未覆蓋任何一方。請核對下方版本後明確選擇。'); }
    } catch (error) {
      if (!live.current || current !== generation.current) return;
      if ([401, 403].includes(status(error) ?? 0)) { setBlocked(true); setView(null); setRemote(null); }
      else if (status(error) === 404 && serverRevision === 0) { setUncertain(false); setMessage('伺服器尚無此草稿；保留相同草稿 ID，可再次保存。'); }
      else setMessage('查回失敗，仍未確認保存。請保留此頁再查回。');
    } finally { if (live.current && current === generation.current) setPending(false); }
  }
  if (blocked) return <p role="alert">登入或權限已變更，已隱藏草稿。請重新登入後開啟。</p>;
  return <main className="receipt-draft-editor">
    <header className="receipt-draft-heading">
      <p className="receipt-draft-eyebrow">RECEIVING / 01</p>
      <h1>人工收貨草稿</h1>
      <p className="receipt-draft-intro">私人草稿不會入庫、放行庫存或付款。請先保存，再核對單據與批次。</p>
    </header>
    {blocker.state === 'blocked' && <section role="dialog" aria-label="離開草稿確認">
      <p>{pending || uncertain ? '保存仍在處理或尚未確認，請留在此頁查回結果。' : '離開會放棄本頁未保存變更，已保存版本保留。'}</p>
      <button type="button" onClick={() => blocker.reset()}>留在草稿</button>
      <button type="button" disabled={pending || uncertain} onClick={() => blocker.proceed()}>放棄未保存變更並離開</button>
    </section>}
    {listLoading && <p role="status">載入我的草稿…</p>}
    {listError && <p role="alert">{listError}<button type="button" onClick={() => setRetry(n => n + 1)}>重試清單</button></p>}
    <section className="receipt-draft-list" aria-label="已保存草稿">
      <div className="receipt-draft-list-header">
        <h2>我的草稿</h2>
        <button className="btn btn-primary" type="button" disabled={!scope || pending || dirty || !editable} onClick={fresh}>新增私人草稿</button>
      </div>
      {list && <>
        {list.data.length === 0 ? <p>尚無已保存草稿。</p> : <div className="receipt-draft-list-items">{list.data.map(row => <button className="btn btn-ghost" key={row.id} type="button" disabled={pending || dirty}
          onClick={() => setParams({ draft: row.id })}>{row.title} · v{row.revision}</button>)}</div>}
        <nav className="receipt-draft-pagination" aria-label="草稿分頁">
          <button className="btn btn-ghost" type="button" disabled={page <= 1 || pending || dirty} onClick={() => setPage(p => p - 1)}>草稿上一頁</button>
          <span>第 {page} 頁，共 {list.total} 份。</span>
          <button className="btn btn-ghost" type="button" disabled={page * 50 >= list.total || pending || dirty} onClick={() => setPage(p => p + 1)}>草稿下一頁</button>
        </nav>
      </>}
    </section>
    {selectedId && !view && !pending && <button type="button" onClick={() => setParams({})}>回到草稿清單</button>}
    {selectedId && !view && !pending && <button type="button" onClick={() => setOpenRetry(n => n + 1)}>重試開啟草稿</button>}
    {message && <p role={uncertain ? 'alert' : 'status'}>{message}</p>}
    {view && <>
      <button type="button" disabled={pending || uncertain} onClick={() => dirty ? setDiscarding(true) : setParams({})}>關閉本頁草稿</button>
      {discarding && <section role="dialog" aria-label="確認放棄未保存內容"><p>只放棄本頁未保存內容，已保存版本保留。</p><button type="button" onClick={() => { allowNavigation.current = true; setParams({}); }}>確認放棄未保存內容</button><button type="button" onClick={() => setDiscarding(false)}>繼續編輯</button></section>}
      {serverRevision > 0 && scope && selectedId===view.draft.id && !dirty && !pending && !uncertain && !remote &&
        <ReceiptOriginals handoff={handoff} tenant={scope.tenantId} owner={ownerId} draft={view.draft.id} revision={serverRevision} onDenied={deny} />}
      {serverRevision > 0 && scope && selectedId === view.draft.id && <ReceiptDraftHistory canReadCost={canReadCost} key={JSON.stringify([scope.tenantId, ownerId, view.draft.id])} id={view.draft.id} ownerId={ownerId} tenantId={scope.tenantId} revision={serverRevision} onDenied={deny} />}
      <label className="receipt-draft-title">草稿名稱<input value={title} maxLength={120} disabled={!editable || pending || uncertain} onChange={event => setTitle(event.target.value)} /></label>
      <section className="receipt-draft-save-panel" aria-label="草稿保存">
        <p>伺服器版本 {serverRevision} · {uncertain ? (pending ? '查回保存結果中' : '保存結果待確認') : pending ? '保存中' : dirty ? '有未保存變更' : '已保存'}</p>
        <div className="receipt-draft-save-actions">
          <button type="button" disabled={!editable || pending || uncertain || !dirty || !title.trim()} onClick={() => void save()}>保存草稿</button>
          {uncertain && <button type="button" disabled={pending} onClick={() => void recover()}>查回保存結果</button>}
        </div>
      </section>
      <p>商品第 {productPage} 頁（每頁最多 50 筆）。請明確選取，查無資料不自動建立商品。</p>
      <button type="button" disabled={productPage <= 1 || pending} onClick={() => setProductPage(p => p - 1)}>商品上一頁</button>
      <button type="button" disabled={productPage * 50 >= productTotal || pending} onClick={() => setProductPage(p => p + 1)}>商品下一頁</button>
      <ReceiptDraftEditor draft={view.draft} products={products} productsState={productState} disabled={!editable || pending || uncertain}
        dispatch={dispatch} onProductsRetry={() => setRetry(n => n + 1)} />
      {canOperate && serverRevision > 0 && selectedId === view.draft.id && !dirty && !pending && !uncertain && !remote &&
        view.draft.lines.some(line => line.review) && <section aria-label="已核對行的正式收貨">
          <h2>正式收貨</h2>
          <ul>{view.draft.lines.map((line, i) => line.review && <li key={line.id}>
            <Link to={`/inventory/operations/receiving/${view.draft.id}/${line.id}/${serverRevision}`}>
              辦理第 {i + 1} 行收貨 · {line.fields.batchNumber}
            </Link>
          </li>)}</ul>
        </section>}
      {remote && <section aria-label="伺服器版本比較">
        <h2>伺服器版本 {remote.revision}：{remote.payload.title}</h2>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(remote.payload, null, 2)}</pre>
        <button type="button" disabled={pending} onClick={() => { install(remote); setRemote(null); setUncertain(false); setMessage('已明確採用伺服器版本。'); }}>放棄本頁未保存內容，採用伺服器版本</button>
        <button type="button" disabled={pending} onClick={() => { setServerRevision(remote.revision); setRemote(null); setUncertain(false); setMessage('保留本頁內容，請重新核對後明確保存為下一版。'); }}>保留本頁內容，準備另存下一版</button>
      </section>}
    </>}
  </main>;
}
