import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { productPackagesApi } from '../../api/productPackages';

export default function ReceiptPackageFields({ productId, actorId }: { productId: string; actorId: string }) {
  const [usePackage, setUsePackage] = useState(false);
  const history = useQuery({
    queryKey: ['product-packages', actorId, productId],
    queryFn: ({ signal }) => productPackagesApi.list(productId, signal),
    enabled: usePackage,
  });
  const revisions = history.data?.packages.flatMap(pack => pack.revisions.filter(r => !r.retiredAt)) ?? [];
  const unit = history.data?.product.stockUnitLabel;
  return <>
    <label><input type="checkbox" checked={usePackage} onChange={event => setUsePackage(event.target.checked)} />按已核對包裝收貨</label>
    {usePackage && <>
      <label>包裝版本 <select aria-label="包裝版本" name="packageRevisionId" required defaultValue="">
        <option value="">選擇包裝版本</option>
        {revisions.map(r => <option key={r.id} value={r.id} disabled={!r.unitsPerPackage || !unit}>
          {r.label} · 第 {r.revision} 版 · {r.unitsPerPackage && unit ? `${r.unitsPerPackage} ${unit}` : '換算未知'}
        </option>)}
      </select></label>
      <label>實到包數 <input name="packageCount" type="number" min="1" max="2147483647" step="1" required /></label>
      {history.isError && <p role="alert">包裝版本未能讀取。<button type="button" onClick={() => void history.refetch()}>重讀包裝版本</button></p>}
    </>}
  </>;
}
