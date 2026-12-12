import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { StockWorkspace } from '../../../../packages/contracts/src/v2/stock-workspace';
import {
  freezePost,
  finishPost,
  type PendingPost,
} from '../../../../packages/contracts/src/v2/browser-command';
import type { ReceiptFields } from '../../domain/receiptDraft';
import ReceiptPackageFields from './ReceiptPackageFields';
import { inventoryApi } from '../../api/inventory';
import { stockActions as actions, stockFields, type StockAction as Action } from '../../../../packages/contracts/src/v2/stock-operations';
import { canReadStockPost, keepStockPost, lookupStockPost, readStockPost, sendStockPost, stockPostFailure } from '../../api/stockOperations';
import { currentAuthGeneration } from '../../api/authSession';
import './StockOperations.css';
import { loadStockWorkspace } from '../../api/stockWorkspace';
import { isReportAccessDenied } from '../../components/ReportReadNotice';
import { StockWorkspaceNotice, StockWorkspaceView } from './StockWorkspaceView';
import StockLedgerReplay from './StockLedgerReplay';
import { useAuth } from '../../hooks/authContext';

const names: Record<Action, string> = {
  'purchase-lines': '建立訂購行',
  'receipt-approvals': '核准到貨分配',
  deliveries: '收貨過帳',
  returns: '實物退回隔離',
  'return-releases': '檢查放行', 'return-dispositions':'隔離品處置',
};
const numberField = (data: FormData, key: string) => {
  const value = data.get(key);
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('數量須為非負整數');
  return Number(value);
};
function commandBody(action: Action, data: FormData, ws: StockWorkspace, productId: string) {
  const value = (name: string) => String(data.get(name) ?? '').trim();
  switch (action) {
    case 'purchase-lines':
      return {
        productId,
        stockLocationId: value('stockLocationId'),
        orderedQuantity: numberField(data, 'orderedQuantity'),
        ...(value('supplierId') ? { supplierId: value('supplierId') } : {}),
      };
    case 'receipt-approvals': {
      const line = ws.purchaseLines.find((l) => l.id === value('purchaseLineId'));
      if (!line) throw new Error('請重新選擇訂購行');
      return {
        purchaseLineId: line.id,
        lineRevision: line.revision,
        batchNumber: value('batchNumber'),
        expiryDate: new Date(value('expiryDate') + 'T00:00:00Z').toISOString(),
        sourceRevision: value('sourceRevision'),
        unitCost: value('unitCost'),
        ...(value('packageRevisionId') ? {packageRevisionId: value('packageRevisionId'), packageCount: numberField(data, 'packageCount')} : {}),
        delivered: numberField(data, 'delivered'),
        released: numberField(data, 'released'),
        quarantined: numberField(data, 'quarantined'),
        pending: numberField(data, 'pending'),
        rejected: numberField(data, 'rejected'),
      };
    }
    case 'deliveries':
      return { approvalId: value('approvalId') };
    case 'returns':
      return {
        allocationId: value('allocationId'),
        stockLocationId: value('stockLocationId'),
        observedBatchId: value('observedBatchId') || null,
        quantity: numberField(data, 'quantity'),
        reason: value('reason'),
      };
    case 'return-dispositions':
      return {returnId:value('returnId'),quantity:numberField(data,'quantity'),outcome:value('outcome'),reason:value('reason'),evidenceRef:value('evidenceRef'),
        ...(value('outcome')==='TO_SUPPLIER'?{supplierId:value('supplierId')}:{})};
    case 'return-releases':
      return {
        returnId: value('returnId'),
        quantity: numberField(data, 'quantity'),
        reason: value('reason'),
      };
  }
}
function Qty({ name, label, min = 1, source }: { name: string; label: string; min?: number; source?: string }) {
  return (
    <label>
      {label}{' '}
      <input
        name={name}
        type="number"
        min={min}
        max={2147483647}
        step="1"
        required
        readOnly={!!source}
        defaultValue={source ? Number(source) : min === 0 ? 0 : undefined}
      />
    </label>
  );
}
export function OperationForm({
  ws,
  productId,
  source,
  refreshing = false,
  reload,
}: {
  ws: StockWorkspace;
  productId: string;
  source?: { revision: string; fields: ReceiptFields };
  refreshing?: boolean;
  reload: () => Promise<unknown>;
}) {
  const approvals = ws.approvals.filter(a => !source || a.sourceRevision === source.revision);
  const linePrefix = source?.revision.slice(0, source.revision.lastIndexOf(':') + 1);
  const postedSource = !!linePrefix && ws.approvals.some(a => a.posted && a.sourceRevision?.startsWith(linePrefix));
  const [action, setAction] = useState<Action>(() => {
    if (!source) return 'purchase-lines';
    return approvals.some(a => !a.posted) ? 'deliveries' : 'receipt-approvals';
  });
  const fields = source?.fields;
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef(false);
  const key = JSON.stringify(['store-stock-command', ws.scope.tenantId, ws.scope.storeId, ws.scope.actorId]);
  const {hasPermission} = useAuth();
  const suppliers = useQuery({
    queryKey: ['stock-operation-suppliers', ws.scope],
    queryFn: ({ signal }) => inventoryApi.getSuppliers(signal),
    enabled: (action === 'purchase-lines'||action==='return-dispositions') && hasPermission('read:suppliers'),
  });
  let saved: PendingPost | null = null;
  try {
    saved = readStockPost(key);
  } catch {
    return <p role="alert">待核對命令無法讀取，請保留分頁。</p>;
  }
  const current = (saved?.path as Action) || action;
  // Use the server-projected capabilities, including the original command on recovery.
  const allowed = (operation: Action, released?: unknown) => {
    switch (operation) {
      case 'purchase-lines':
      case 'deliveries': return ws.policy.canReceive;
      case 'returns': return ws.policy.canReceive && ws.policy.canSeeOrders;
      case 'return-dispositions': return ws.policy.canDisposeReturn===true;
      case 'return-releases': return ws.policy.canInspectRelease;
      case 'receipt-approvals': return ws.policy.canApprove && (!Number(released) || ws.policy.canRelease);
    }
  };
  const permitted = allowed(current, saved?.body.released);
  const compatible = !saved || canReadStockPost(saved);
  const sameSource = !saved || !source ||
    (current === 'purchase-lines' && saved.body.productId === productId) ||
    (current === 'receipt-approvals' && saved.body.sourceRevision === source.revision) ||
    (current === 'deliveries' && approvals.some(a => a.id === saved?.body.approvalId));
  const canRecover = !busy && !refreshing && permitted && compatible && !saved?.conflict;
  const missingLocation = !saved && (current === 'purchase-lines' || current === 'returns') && !ws.locations.length;
  const locName = (id: string) => ws.locations.find((l) => l.id === id)?.name ?? id;
  const locations = (
    <label>
      庫位{' '}
      <select aria-label="庫位" name="stockLocationId" required defaultValue="">
        <option value="">選擇庫位</option>
        {ws.locations.map((l) => (
          <option key={l.id} value={l.id}>
            {l.name}
          </option>
        ))}
      </select>
    </label>
  );
  async function run(form: HTMLFormElement | null, mode: 'new' | 'read' | 'replay') {
    if (!form || ref.current || refreshing || !permitted || missingLocation || (!saved && postedSource)) return;
    if (mode === 'new' ? !!saved : (!saved || !canRecover || (mode === 'replay' && !sameSource))) return;
    const generation = currentAuthGeneration();
    const active = () => form.isConnected && generation === currentAuthGeneration();
    ref.current = true;
    setBusy(true);
    setFeedback('');
    let cmd: PendingPost | null = null;
    try {
      const stored = readStockPost(key);
      if (stored?.conflict || JSON.stringify(saved) !== JSON.stringify(stored)) {
        setFeedback('待確認的命令已變更，請重新核對。');
        return;
      }
      if (stored) {
        if (!allowed(stored.path as Action, stored.body.released)) return;
        cmd = stored;
      } else {
        const fields = stockFields[action].safeParse(commandBody(action, new FormData(form), ws, productId));
        if (!fields.success) {
          const issue = fields.error.issues[0];
          setFeedback(issue?.code === 'custom' && !issue.path.length ? issue.message
            : issue?.path[0] === 'unitCost' ? '請輸入正數單位成本，最多四位小數。' : '欄位內容不符，請核對作業資料。');
          return;
        }
        if (!allowed(action, 'released' in fields.data ? fields.data.released : undefined)) return;
        cmd = freezePost(key, actions, action, fields.data);
      }
      let id: string;
      if (mode === 'read') {
        const result = await lookupStockPost(ws.scope, cmd);
        if (!active()) return;
        if (result.status !== 'SUCCEEDED') {
          setFeedback(keepStockPost(key, cmd, result.status));
          if (result.status === 'DENIED') void reload();
          return;
        }
        id = result.id;
      } else {
        id = await sendStockPost(cmd);
      }
      // A late result cannot resolve the command in a different form or session.
      if (!active()) return;
      if (JSON.stringify(readStockPost(key)) !== JSON.stringify(cmd)) {
        setFeedback('待確認的命令已變更，請重新核對。');
        return;
      }
      finishPost(key, cmd);
      setFeedback(names[cmd.path as Action] + '完成，來源紀錄 ' + id);
      form.reset();
      if (source && sameSource && cmd.path === 'purchase-lines') setAction('receipt-approvals');
      if (source && sameSource && cmd.path === 'receipt-approvals') setAction('deliveries');
      void reload();
    } catch (error) {
      if (!active()) return;
      if (cmd && mode !== 'read') {
        setFeedback(stockPostFailure(key, cmd, mode === 'replay', error));
        void reload();
      } else {
        setFeedback('無法核對表單或保存的命令，請保留本分頁並核對資料。');
      }
    } finally {
      ref.current = false;
      setBusy(false);
    }
  }
  const batches = new Map(
    ws.balances.filter((b) => b.batchId && b.batchNumber).map((b) => [b.batchId!, b.batchNumber!]),
  );
  // Original sales are independently scoped and may refer to a balance
  // beyond the workspace's 200-row limit. Use their verified batch labels too.
  for (const allocation of ws.allocations) {
    if (allocation.batchNumber && !batches.has(allocation.batchId)) batches.set(allocation.batchId, allocation.batchNumber);
  }
  return (
    <div className="card stock-operations">
      <label>
        作業{' '}
        <select aria-label="作業"
          value={current}
          disabled={busy || !!saved}
          onChange={(e) => {
            setAction(e.target.value as Action);
            setFeedback('');
          }}
        >
          {actions.filter(a => !source || saved?.path === a || ['purchase-lines', 'receipt-approvals', 'deliveries'].includes(a)).map((a) => (
            <option key={a} value={a}>
              {names[a]}
            </option>
          ))}
        </select>
      </label>
      {postedSource && <p role="status">這一草稿行已過帳。</p>}
      {!permitted && <p role="status">目前權限或門店政策不允許此作業。{saved ? '原命令仍保留，請先核對，勿另建交易。' : '可以繼續查閱庫存。'}</p>}
      {missingLocation && <p role="status">本店尚無可用庫位，請管理員先設定本店庫位，再重新載入。</p>}
      <form key={JSON.stringify([key, current, productId, source?.revision, permitted])} aria-busy={busy}
        onSubmit={e => { e.preventDefault(); if (!saved) void run(e.currentTarget, 'new'); }}>
        {saved && (
          <div className="stock-command-recovery">
            <p>{busy ? '正在核對原命令，請稍候。' : saved.conflict ? '命令衝突（CONFLICT），請保留命令供核對。'
              : !compatible ? '原命令的欄位版本無法核對，請保留分頁。'
              : '結果未知（UNKNOWN），請先查回。查回只讀取收據，重送會再次提交原作業。'}</p>
            <p>原作業「{names[current]}」 · 命令編號 {saved.body.commandId}</p>
            {!sameSource && <p>此命令未能對應目前草稿行。如需重送，請回原作業或庫存過帳頁核對。</p>}
          </div>
        )}
          <fieldset disabled={busy || !!saved || !permitted || missingLocation} hidden={!!saved}>
            {action === 'purchase-lines' && (
              <>
                {locations}
                <Qty name="orderedQuantity" label="訂購數量" />
                <label>
                  供應商{' '}
                  <select aria-label="供應商" name="supplierId" defaultValue="">
                    <option value="">未指定</option>
                    {suppliers.data?.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {action === 'receipt-approvals' && (
              <>
                <label>
                  訂購行{' '}
                  <select aria-label="訂購行" name="purchaseLineId" defaultValue="" required>
                    <option value="">選擇訂購行</option>
                    {ws.purchaseLines
                      .filter((l) => l.productId === productId && l.orderedQuantity > l.deliveredQuantity)
                      .map((l) => (
                        <option key={l.id} value={l.id}>
                          {locName(l.stockLocationId)} · 已收 {l.deliveredQuantity}/{l.orderedQuantity} ·{' '}
                          {l.id}
                        </option>
                      ))}
                  </select>
                </label>
                {source ? <input type="hidden" name="sourceRevision" value={source.revision} /> : <label>
                  來源單號與版本 <input name="sourceRevision" required />
                </label>}
                <label>
                  批號 <input name="batchNumber" required defaultValue={fields?.batchNumber} readOnly={!!fields} />
                </label>
                <label>
                  有效期限 <input type="date" name="expiryDate" required defaultValue={fields?.expiryDate} readOnly={!!fields} />
                </label>
                <label>
                  本次實收單位成本 <input name="unitCost" inputMode="decimal" required defaultValue={fields?.unitCost} readOnly={!!fields?.unitCost} />
                </label>
                <ReceiptPackageFields productId={productId} actorId={ws.scope.actorId} />
                <Qty name="delivered" label="本次到貨" source={fields?.quantity} />
                <Qty key={String(ws.policy.canRelease)} name="released" label="合格放行" min={0} source={ws.policy.canRelease ? undefined : '0'} />
                {!ws.policy.canRelease && <small>無批次放行權限，仍可核准不含放行數量的到貨。</small>}
                <Qty name="quarantined" label="驗收隔離" min={0} source={fields?.quarantineQuantity} />
                <Qty name="pending" label="待驗" min={0} />
                <Qty name="rejected" label="拒收" min={0} source={fields?.rejectedQuantity} />
              </>
            )}
            {action === 'deliveries' && (
              <label>
                已核准到貨{' '}
                <select aria-label="已核准到貨" name="approvalId" required defaultValue="">
                  <option value="">選擇到貨紀錄</option>
                  {approvals
                    .filter((a) => !a.posted)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.batchNumber} · {a.delivered} 件 · {a.id}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {action === 'returns' && (
              <>
                <label>
                  原銷售出庫{' '}
                  <select aria-label="原銷售出庫" name="allocationId" required defaultValue="">
                    <option value="">選擇出庫明細</option>
                    {ws.allocations
                      .filter((a) => a.quantity > a.returnedQuantity)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.orderId} · {a.batchNumber} · 可退 {a.quantity - a.returnedQuantity}
                        </option>
                      ))}
                  </select>
                </label>
                {locations}
                <label>
                  實際辨識批號{' '}
                  <select aria-label="實際辨識批號" name="observedBatchId" defaultValue="">
                    <option value="">無法辨識，保留隔離</option>
                    {[...batches].map(([id, num]) => (
                      <option key={id} value={id}>
                        {num}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {action==='return-dispositions'&&<><label>處置方式 <select name="outcome"><option value="TO_SUPPLIER">退供應商</option><option value="SCRAPPED">報廢</option><option value="OTHER_REMOVAL">其他有憑據的實物移出</option></select></label>
              <label>處置憑據編號 <input name="evidenceRef" required maxLength={120}/></label><label>退供應商時必選 <select name="supplierId"><option value="">選擇供應商</option>{suppliers.data?.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label></>}
            {(action === 'return-releases'||action==='return-dispositions') && (
              <label>
                待檢退回{' '}
                <select aria-label="待檢退回" name="returnId" required defaultValue="">
                  <option value="">選擇退回紀錄</option>
                  {ws.returns
                    .filter((r) => (r.batchId||action==='return-dispositions') && r.quantity > r.releasedQuantity+(r.disposedQuantity??0))
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {batches.get(r.batchId!) ?? r.batchId} · 待處理 {r.quantity - r.releasedQuantity-(r.disposedQuantity??0)} ·{' '}
                        {r.id}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {(action === 'returns' || action === 'return-releases'||action==='return-dispositions') && (
              <>
                <Qty name="quantity" label="處理數量" />
                <label>
                  {action === 'returns' ? '退回原因' : action==='return-dispositions'?'處置原因':'檢查結果與放行理由'} <input name="reason" required />
                </label>
              </>
            )}
          </fieldset>
        {saved ? (
          <div className="stock-command-actions">
            <button type="button" className="btn btn-primary" disabled={!canRecover}
              onClick={e => void run(e.currentTarget.form, 'read')}>查回原命令</button>
            <button type="button" disabled={!canRecover || !sameSource}
              onClick={e => void run(e.currentTarget.form, 'replay')}>重送原命令</button>
          </div>
        ) : (
          <button type="submit" className="btn btn-primary"
            disabled={busy || refreshing || !permitted || missingLocation || postedSource}>{names[action]}</button>
        )}
      </form>
      {feedback && <p role="status" aria-label="庫存命令結果">{feedback}</p>}
    </div>
  );
}
export default function StockOperationsPage() {
  const { user } = useAuth();
  return user ? <StockOperations key={user.id} actorId={user.id} /> : <p role="alert">請登入後再查詢庫存。</p>;
}

function StockOperations({ actorId }: { actorId: string }) {
  const tenant = useRef<string | undefined>(undefined);
  const [page, setPage] = useState(1),
    [product, setProduct] = useState(''),
    [order, setOrder] = useState(''),
    [orderFilter, setOrderFilter] = useState('');
  const products = useQuery({
    queryKey: ['operations-products', actorId, page],
    gcTime: 0,
    queryFn: () => inventoryApi.getProducts({ page: String(page) }),
  });
  const workspace = useQuery({
    queryKey: ['operations-workspace', actorId, product, orderFilter],
    enabled: !!product,
    gcTime: 0, retry: false, refetchOnMount: 'always',
    queryFn: async ({ signal }) => {
      const filter = { productId: product, ...(orderFilter ? { orderId: orderFilter } : {}) };
      const result = await loadStockWorkspace(filter, actorId, signal, tenant.current);
      signal.throwIfAborted();
      tenant.current = result.scope.tenantId;
      return result;
    },
  });
  const failed = products.isError || workspace.isError;
  const ws = !failed && workspace.isFetchedAfterMount ? workspace.data : undefined;
  const denied = isReportAccessDenied(products.error) || isReportAccessDenied(workspace.error);
  return (
    <main>
      <h1 className="stock-title">庫存過帳</h1>
      <div className="card stock-operations">
        <label>
          商品{' '}
          <select aria-label="商品"
            value={product}
            onChange={(e) => {
              setProduct(e.target.value);
              setOrderFilter('');
              setOrder('');
            }}
          >
            <option value="">選擇商品</option>
            {products.data?.data.map((p) => (
              <option key={p.id} value={p.id}>
                {p.sku} · {p.name}
              </option>
            ))}
          </select>
        </label>
        {products.data && products.data.total > products.data.limit && (
          <div>
            <button
              disabled={page === 1}
              onClick={() => {
                setPage(page - 1);
                setProduct('');
              }}
            >
              上一頁商品
            </button>{' '}
            第 {page} 頁{' '}
            <button
              disabled={page * products.data.limit >= products.data.total}
              onClick={() => {
                setPage(page + 1);
                setProduct('');
              }}
            >
              下一頁商品
            </button>
          </div>
        )}
        <form className="stock-filter-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (product && ws?.policy.canSeeOrders !== false) setOrderFilter(order.trim());
          }}
        >
          <label>
            篩選原訂單 ID <input disabled={!product || ws?.policy.canSeeOrders === false} value={order} onChange={(e) => setOrder(e.target.value)} />
          </label>
          <button disabled={!product || ws?.policy.canSeeOrders === false}>查詢出庫明細</button>
          {orderFilter && <button type="button" onClick={() => { setOrder(''); setOrderFilter(''); }}>清除訂單篩選</button>}
          {product && !failed && <button type="button" disabled={workspace.isFetching} onClick={() => void workspace.refetch()}>更新庫存資料</button>}
        </form>
      </div>
      {product && workspace.isFetching && !ws && <p role="status">正在讀取本店庫存…</p>}
      {failed && (
        <p role="alert" className="stock-read-error">
          {denied ? '讀取遭拒，請核對權限。' : '庫存資料無法核對，請重新查詢。'} 待確認命令仍保留。{' '}
          <button
            onClick={() => {
              void products.refetch();
              if (product) void workspace.refetch();
            }}
          >
            重新查詢
          </button>
        </p>
      )}
      {ws && (
        <>
          <StockWorkspaceNotice ws={ws} refreshing={workspace.isFetching} />
          <OperationForm
            refreshing={workspace.isFetching}
            key={JSON.stringify([ws.scope, product])}
            ws={ws}
            productId={product}
            reload={() => workspace.refetch()}
          />
          {!workspace.isFetching && <>
            <StockLedgerReplay key={JSON.stringify([ws.scope, product, workspace.dataUpdatedAt])} ws={ws} productId={product} />
            <StockWorkspaceView ws={ws} />
          </>}
        </>
      )}
    </main>
  );
}
