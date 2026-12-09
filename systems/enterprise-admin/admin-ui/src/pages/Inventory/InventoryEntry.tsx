import { useSearchParams } from 'react-router-dom';
import ProductListPage from './ProductListPage';
import InventoryWorkbench from './InventoryWorkbench';
export default function InventoryEntry() {
    const [params] = useSearchParams();
    return params.get('view') === 'workbench' ? <InventoryWorkbench /> : <ProductListPage />;
}
