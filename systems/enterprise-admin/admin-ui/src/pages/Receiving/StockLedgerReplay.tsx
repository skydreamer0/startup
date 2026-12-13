import { useQuery } from '@tanstack/react-query';
import { readStockLedgerReplay } from '../../../../packages/contracts/src/v2/stock-ledger-replay';
import type { StockWorkspace } from '../../../../packages/contracts/src/v2/stock-workspace';
import { confirmedRead } from '../../api/confirmed';
import { readStockLedgerV2 } from '../../api/contract-client.generated';
import { isReportAccessDenied } from '../../components/ReportReadNotice';
import { useAuth } from '../../hooks/authContext';

const labels: Record<string,string> = {
  RELEASED: '已放行', QUARANTINE: '隔離', BLOCKED: '封鎖', EXPIRED: '過期',
};

export default function StockLedgerReplay({ ws, productId }: { ws: StockWorkspace; productId: string }) {
  const { user, hasPermission } = useAuth();
  const permitted = user?.id === ws.scope.actorId && hasPermission('read:products');
  const result = useQuery({
    queryKey: ['stock-ledger-replay', ws.scope, productId],
    enabled: false,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = confirmedRead(await readStockLedgerV2({ productId }, { signal }), 2);
      return readStockLedgerReplay(response.data, productId);
    },
  });
  const data = permitted && result.isFetchedAfterMount && !result.isFetching && !result.isError ? result.data : undefined;
  return <section className="card stock-operations" aria-label="本店商品流水比對">
    <h2>本店商品流水比對</h2>
    {permitted && <button type="button" disabled={result.isFetching} onClick={() => void result.refetch()}>
      {result.isFetching ? '比對中…' : '比對此商品流水'}
    </button>}
    {(!permitted || isReportAccessDenied(result.error)) ? <p role="alert">DENIED：請確認登入與商品讀取權限。</p>
      : result.isError && <p role="alert">讀取流水比對失敗，請重新查詢。</p>}
    {data && (data.rows.length === 0 ? <p role="status">UNKNOWN：本店尚無此商品的流水或餘額可比對。</p> : <>
      <p role="status">{data.matches ? '各筆帳存與流水重建數量相符。' : '帳存與流水重建數量有差異。'}</p>
      <table>
        <thead><tr><th>批次</th><th>庫位</th><th>處置</th><th>帳存</th><th>流水重建</th><th>差異（帳存減重建）</th></tr></thead>
        <tbody>{data.rows.map(row => <tr key={JSON.stringify([row.batchId,row.stockLocationId,row.disposition])}>
          <td>{ws.balances.find(b => b.batchId === row.batchId)?.batchNumber ?? row.batchId ?? '未知批次'}</td>
          <td>{ws.locations.find(l => l.id === row.stockLocationId)?.name ?? row.stockLocationId ?? '未知庫位'}</td>
          <td>{labels[row.disposition] ?? row.disposition}</td>
          <td>{row.stored}</td><td>{row.rebuilt}</td><td>{row.difference}</td>
        </tr>)}</tbody>
      </table>
    </>)}
  </section>;
}
