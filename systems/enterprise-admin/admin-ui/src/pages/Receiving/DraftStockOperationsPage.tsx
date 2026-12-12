import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { currentAuthGeneration } from '../../api/authSession';
import { loadStockWorkspace } from '../../api/stockWorkspace';
import { StockWorkspaceNotice } from './StockWorkspaceView';
import { isDraftId, receivingDraftsApi } from '../../api/receivingDrafts';
import { useAuth } from '../../hooks/authContext';
import { OperationForm } from './StockOperationsPage';

type Reference = { draftId: string; lineId: string; revision: number };
function parseReference({draftId, lineId, revision}: Record<string, string | undefined>): Reference | undefined {
  if (isDraftId(draftId) && isDraftId(lineId) && revision && /^[1-9]\d{0,9}$/.test(revision) && Number(revision) <= 2147483647) {
    return { draftId, lineId, revision: Number(revision) };
  }
}
const isWholeCount = (value: string) => /^\d+(?:\.0+)?$/.test(value) && Number(value) <= 2147483647;

async function loadSource(ref: Reference, ownerId: string, signal: AbortSignal, canReadCost: boolean) {
  const saved = await receivingDraftsApi.get(ref.draftId, signal, canReadCost);
  if (saved.id !== ref.draftId || saved.ownerId !== ownerId) throw new Error('DENIED：無權讀取此草稿。');
  const index = saved.payload.lines.findIndex(line => line.id === ref.lineId);
  const line = saved.payload.lines[index];
  if (saved.revision !== ref.revision || !line?.reviewed) throw new Error('CONFLICT：草稿已變更或該行尚未核對。請開啟目前版本。');
  const fields = line.fields;
  if (!isWholeCount(fields.quantity) || Number(fields.quantity) < 1 ||
      [fields.quarantineQuantity, fields.rejectedQuantity].some(n => n && !isWholeCount(n))) {
    throw new Error('正式收貨需要整數庫存單位。請重新核對並保存草稿。');
  }
  if (fields.unitCost && (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/.test(fields.unitCost) || !/[1-9]/.test(fields.unitCost))) {
    throw new Error('正式收貨需要正數單位成本，最多四位小數。請核對並保存草稿。');
  }
  const ws = await loadStockWorkspace({ productId: fields.productId }, ownerId, signal, saved.tenantId);
  return { title: saved.payload.title, index, fields, ws, revision: `rd1:${saved.id.toLowerCase()}:${line.id.toLowerCase()}:${saved.revision}` };
}

export default function DraftStockOperationsPage() {
  const params = useParams();
  const ref = parseReference(params);
  const { user, loading, hasPermission } = useAuth();
  const canReadCost = hasPermission('create:products') || hasPermission('update:products') || hasPermission('read:reports');
  const allowed = !loading && !!user && hasPermission('read:products');
  const scope = JSON.stringify([user?.id, currentAuthGeneration(), user?.permissions, canReadCost]);
  const query = useQuery({
    queryKey: ['stock-draft-line', user?.id, params.draftId, params.lineId, params.revision, scope],
    enabled: allowed && !!ref,
    queryFn: ({ signal }) => {
      if (!allowed || !user || !ref) throw new Error('無法辨識草稿來源。');
      return loadSource(ref, user.id, signal, canReadCost);
    },
    gcTime: 0,
    retry: false,
    refetchOnMount: 'always',
  });
  const data = query.data;
  let message: string | undefined;
  if (!allowed || !ref) message = '無法辨識草稿來源或目前身分。';
  else if (query.isError) {
    const error = query.error;
    const status = (error as { response?: { status?: number } }).response?.status;
    message = status === 403 || status === 401 ? 'DENIED：無權存取收貨資料。'
      : status === 404 ? '找不到這一份私人草稿。'
      : /^(CONFLICT|DENIED|正式收貨)/.test(error.message) ? error.message : '讀取草稿或庫存失敗，請重新查詢。';
  }
  return <main>
    <h1>草稿行收貨</h1>
    <Link to={ref ? `/receiving?draft=${ref.draftId}` : '/receiving'}>返回私人收貨草稿</Link>
    {message ? <section><p role="alert">{message}</p><button onClick={() => void query.refetch()} disabled={!allowed || !ref}>重新查詢</button> <Link to="/inventory/operations">開啟庫存過帳核對待確認命令</Link></section>
      : !data || !query.isFetchedAfterMount ? <p role="status">載入已保存的草稿版本…</p>
      : <>
        <h2>{data.title} · 第 {data.index + 1} 行 · 版本 {params.revision}</h2>
        <p>批號 {data.fields.batchNumber} · 到貨 {data.fields.quantity} {data.fields.baseUnit}</p>
        <StockWorkspaceNotice ws={data.ws} refreshing={query.isFetching} />
        <OperationForm key={JSON.stringify([scope, data.revision, data.ws.scope.storeId])} ws={data.ws} productId={data.fields.productId}
          source={data} refreshing={query.isFetching} reload={() => query.refetch()} />
      </>}
  </main>;
}
