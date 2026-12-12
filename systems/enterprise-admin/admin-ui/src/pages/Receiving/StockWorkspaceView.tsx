import { balanceLimit, workspaceLimit, type StockWorkspace } from '../../../../packages/contracts/src/v2/stock-workspace';

const time = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const labels = {
  purchaseLines: '訂購行', balances: '庫位餘額', allocations: '出庫分攤',
  returns: '實物退回', costLayers: '收貨成本', movements: '過帳紀錄',
};
const states = { RELEASED: '已放行', BLOCKED: '封鎖', QUARANTINE: '隔離' };

export function StockWorkspaceNotice({ ws, refreshing }: { ws: StockWorkspace; refreshing: boolean }) {
  const truncated = (Object.keys(labels) as (keyof typeof labels)[]).filter(key => ws.hasMore?.[key]);
  return <div className="stock-window" role="status" aria-label="本次庫存查詢">
    {refreshing ? '正在更新本店資料，請稍候。' : <>
      {ws.observedAt ? <p>本店資料更新於 <time dateTime={ws.observedAt}>{time.format(new Date(ws.observedAt))}</time>（台北時間）</p>
        : <p>舊版未提供查詢時間及是否還有資料，請核對原單。</p>}
      <p>庫位餘額依編號取前 {balanceLimit} 筆，訂購行、出庫分攤、實物退回、成本與過帳紀錄各取最新 {workspaceLimit} 筆。僅顯示有權查看的資料。</p>
      {truncated.length > 0 && <p><strong>{truncated.map(key => labels[key]).join('、')}尚有其他資料。</strong>
        {ws.hasMore?.purchaseLines && ' 核准與交貨只含目前列出的訂購行。未列出時請先核對原單，勿重複收貨。'}</p>}
      {ws.filter?.orderId && <p>訂單篩選只限出庫分攤及這些分攤的退回紀錄。</p>}
    </>}
  </div>;
}

export function StockWorkspaceView({ ws }: { ws: StockWorkspace }) {
  const locations = new Map(ws.locations.map(l => [l.id, l.code ? l.code + ' · ' + l.name : l.name]));
  return <section className="card stock-operations stock-workspace-view" aria-label="庫存查詢明細">
    <h2>批次庫位餘額</h2>
    <p>實物及保留以商品基本單位顯示。批次狀態與庫存處置分開記錄，實物數量不代表可售量。</p>
    {!ws.balances.length ? <p>此次查詢沒有餘額紀錄。</p> :
      <table aria-label="批次庫位餘額">
        <thead><tr>
          <th>批號與台北效期</th><th>庫位</th><th>批次狀態</th><th>庫存處置</th>
          <th className="stock-qty">實物</th><th className="stock-qty">保留</th>
        </tr></thead>
        <tbody>
          {ws.balances.map(b => (
            <tr key={b.id ?? JSON.stringify([b.batchId, b.stockLocationId, b.disposition])}>
              <td><span aria-hidden="true">批號與台北效期</span>{b.batchNumber ?? '未辨識'}<br />{'expiryDay' in b && b.expiryDay ? b.expiryDay : '效期未確認'}</td>
              <td><span aria-hidden="true">庫位</span>{b.stockLocationId ? locations.get(b.stockLocationId) ?? b.stockLocationId : '未知庫位'}</td>
              <td><span aria-hidden="true">批次狀態</span>{b.lotStatus ? states[b.lotStatus] : '未確認'}</td>
              <td><span aria-hidden="true">庫存處置</span>{states[b.disposition]}</td>
              <td className="stock-qty"><span aria-hidden="true">實物</span>{b.quantity}</td>
              <td className="stock-qty"><span aria-hidden="true">保留</span>{b.reserved}</td>
            </tr>
          ))}
        </tbody>
      </table>}
    {ws.policy.canSeeCost && <>
      <h2>各次收貨成本</h2>
      {ws.costLayers.length === 0 ? <p>此次查詢沒有成本紀錄。</p> : <ul>
        {ws.costLayers.map(c => <li key={c.id}>數量 {c.quantity} · 單位成本 {c.unitCost ?? '未知'} · 流水 {c.movementId}</li>)}
      </ul>}
    </>}
    <h2>過帳紀錄</h2>
    {!ws.movements.length ? <p>此次查詢沒有可見的過帳紀錄。</p> : <ul>
      {ws.movements.map(m => <li key={m.id}>{m.type} · 數量 {m.quantity} · {m.sourceType} {m.sourceId ?? '歷史來源不明'} · {m.id}</li>)}
    </ul>}
  </section>;
}
