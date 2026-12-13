import '../CoolPilot.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import ProductBatchesView from './ProductBatchesView';
import ProductPackagesDialog from './ProductPackagesDialog';
import { isAxiosError } from 'axios';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { inventoryApi, Product, Supplier } from '../../api/inventory';
import { useReaderSession } from '../../hooks/useReaderSession';
import { excelApi } from '../../api/excel';
import PlanGate from '../../components/PlanGate';
import ImportProductsModal from '../../components/ImportProductsModal';
import MedicineLabelDialog from '../../components/MedicineLabelDialog';
import './ProductListPage.css';
import { WorkstationIcon } from '../../components/WorkstationIcon';
import { catalogParams, createProductSchema, updateProductSchema } from '../../../../packages/contracts/src/v1/catalog';
import { isReportAccessDenied } from '../../components/ReportReadNotice';
import { CatalogCreationReview, createResultUnknown, UnconfirmedCreation, useCatalogWriteReview } from './useCatalogCreationReview';

type ProductForm = {
    sku: string;
    name: string;
    englishName: string;
    strength: string;
    dosageForm: string;
    genericName: string;
    nhiCode: string;
    licenseNumber: string;
    description: string;
    supplierId: string;
    costPrice: string;
    retailPrice: string;
    safetyStock: string;
};

type ApiError = {
    response?: {
        data?: {
            error?: {
                message?: string;
            };
        };
    };
};

const emptyProductForm: ProductForm = {
    sku: '',
    name: '',
    englishName: '',
    strength: '',
    dosageForm: '',
    genericName: '',
    nhiCode: '',
    licenseNumber: '',
    description: '',
    supplierId: '',
    costPrice: '0',
    retailPrice: '0',
    safetyStock: '10',
};

export default function ProductListPage() {
    const { user, loading, scope } = useReaderSession();
    if (loading) return <p role="status">確認登入中…</p>;
    if (!user) return <p role="alert">請先登入以查詢商品。</p>;
    if (!user.permissions.includes('read:products')) return <p role="alert">無法讀取商品，請確認權限。</p>;
    return <ProductCatalogue key={scope} scope={scope} permissions={user.permissions} />;
}

function ProductCatalogue({ scope, permissions }: { scope: string; permissions: readonly string[] }) {
    const canUpdate = permissions.includes('update:products');
    const canCreate = permissions.includes('create:products');
    const [searchParams, setSearchParams] = useSearchParams();
    const location = useLocation();
    const navigate = useNavigate();
    const rawPage = searchParams.get('page') ?? '1';
    const parsedPage = /^\d+$/.test(rawPage) ? Number(rawPage) : 1;
    const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
    const filter = { lowStock: searchParams.get('lowStock') === 'true' ? 'true' : '' };
    const productId = searchParams.get('productId') ?? '';
    const search = searchParams.get('search') ?? '';
    const [searchDraft, setSearchDraft] = useState(search);
    useEffect(() => setSearchDraft(search), [search]);
    function submitSearch() {
        setSearchParams(current => {
            const params = new URLSearchParams(current);
            const value = searchDraft.trim();
            if (value) params.set('search', value); else params.delete('search');
            params.set('page', '1');
            return params;
        });
    }
    const returnFocus = useRef<string | null>(null);
    const setPage = useCallback((next: number | ((current: number) => number), replace = false) => {
        setSearchParams(current => {
            const params = new URLSearchParams(current);
            params.set('page', String(typeof next === 'function' ? next(page) : next));
            return params;
        }, { replace });
    }, [page, setSearchParams]);
    function setLowStock(value: string) {
        setSearchParams(current => {
            const params = new URLSearchParams(current);
            if (value === 'true') params.set('lowStock', 'true');
            else params.delete('lowStock');
            params.set('page', '1');
            return params;
        });
    }
    function openBatches(id: string) {
        returnFocus.current = id;
        setSearchParams(current => {
            const params = new URLSearchParams(current);
            params.set('productId', id);
            return params;
        }, { state: { productBatchNavigation: true } });
    }
    function closeBatches() {
        setActionProductId(productId);
        if (location.state?.productBatchNavigation === true) navigate(-1);
        else setSearchParams(current => {
            const params = new URLSearchParams(current);
            params.delete('productId');
            return params;
        }, { replace: true });
    }
    const [actionProductId, setActionProductId] = useState<string | null>(null);
    useEffect(() => setActionProductId(null), [page, filter.lowStock, search]);
    const [showCreate, setShowCreate] = useState(false);
    const [editProduct, setEditProduct] = useState<Product | null>(null);
    const [productForm, setProductForm] = useState<ProductForm>(emptyProductForm);
    const [saving, setSaving] = useState(false);
    const sending = useRef(false);
    const [showImport, setShowImport] = useState(false);
    const [packageProductId, setPackageProductId] = useState<string | null>(null);
    const [labelProduct, setLabelProduct] = useState<Product | null>(null);
    const queryClient = useQueryClient();

    const exportMutation = useMutation({
        mutationFn: () => excelApi.exportProducts(),
        onError: (err) => alert(err instanceof Error ? err.message : 'Export failed'),
    });

    const exportInventoryMutation = useMutation({
        mutationFn: () => excelApi.exportInventory(),
        onError: (err) => alert(err instanceof Error ? err.message : 'Export failed'),
    });

    const { data: productsData, isPending: productsPending, isFetching: productsFetching,
        isSuccess: productsLoaded, isError: productsFailed, dataUpdatedAt: productsUpdatedAt,
        isFetchedAfterMount, fetchStatus,
        error: productsError, refetch: retryProducts } = useQuery({
        queryKey: ['inventory', 'products', { page, lowStock: filter.lowStock, ...(search ? { search } : {}) }, scope],
        queryFn: ({ signal }) => inventoryApi.getProducts({ ...filter, page: String(page), ...(search ? { search } : {}) }, signal, permissions),
        gcTime: 0,
        enabled: !productId,
        retry: false,
        staleTime: 0,
        placeholderData: () => undefined,
    });

    const {
        data: suppliersData, isPending: suppliersLoading, isFetching: suppliersFetching,
        isError: suppliersFailed, isSuccess: suppliersLoaded, error: suppliersError, refetch: retrySuppliers,
    } = useQuery({
        queryKey: ['inventory', 'suppliers', 'choices', scope],
        queryFn: async ({ signal }) => (await inventoryApi.getSuppliers(signal)).map(({ id, name }) => ({ id, name })),
        gcTime: 0,
        enabled: !productId && permissions.includes('read:suppliers'),
        retry: false,
    });

    const loadedProducts = productsLoaded && !productsFetching ? productsData : undefined;
    const totalPages = loadedProducts ? Math.max(1, Math.ceil(loadedProducts.total / loadedProducts.limit)) : 1;
    const recoveringPage = Boolean(loadedProducts && page > totalPages);
    const confirmedProducts = recoveringPage ? undefined : loadedProducts;
    const loading = productsPending || productsFetching || recoveringPage;
    const products: Product[] = confirmedProducts?.data ?? [];
    useEffect(() => {
        if (!productId && loadedProducts && page > totalPages) setPage(totalPages, true);
    }, [loadedProducts, page, totalPages, productId, setPage]);
    useEffect(() => {
        if (productId) { returnFocus.current = productId; return; }
        if (loading || !returnFocus.current) return;
        const opener = document.getElementById(`product-batches-${returnFocus.current}`);
        (opener ?? document.getElementById('inventory-products-title'))?.focus();
        returnFocus.current = null;
    }, [productId, loading]);
    const productStatus = isAxiosError(productsError) ? productsError.response?.status : undefined;
    const accessDenied = isReportAccessDenied(productsError);
    const review = useCatalogWriteReview('商品', scope, accessDenied || !!productId);
    // A changed filter or a later 5xx can clear a previous 403 without
    // confirming access. Only start a new write from a current catalogue.
    const canAdd = canCreate && !!confirmedProducts && isFetchedAfterMount && fetchStatus === 'idle'
        && !saving && !review.blocked;
    const productErrorMessage = productStatus === 403
        ? 'You do not have permission to view products (403).'
        : productStatus
            ? `Unable to load products (HTTP ${productStatus}).`
            : 'Unable to load products. Check your connection and retry.';
    const suppliers: Pick<Supplier, 'id' | 'name'>[] = suppliersLoaded ? suppliersData : [];
    const supplierStatus = isAxiosError(suppliersError) ? suppliersError.response?.status : undefined;
    const supplierErrorMessage = supplierStatus === 403
        ? 'You do not have permission to view suppliers (403).'
        : supplierStatus
            ? `Unable to load suppliers (HTTP ${supplierStatus}).`
            : 'Unable to load suppliers. Check your connection and retry.';
    const selectedSupplierMissing = productForm.supplierId
        && !suppliers.some((supplier) => supplier.id === productForm.supplierId);
    const hasSupplier = !!(editProduct?.supplierId || editProduct?.supplier?.id);
    const retainedSupplierName = editProduct?.supplier?.id === productForm.supplierId
        ? `${editProduct.supplier.name} (current selection)` : 'Current supplier (name unavailable)';

    function openCreate() {
        if (!canAdd || sending.current) return;
        setEditProduct(null);
        setProductForm(emptyProductForm);
        setShowCreate(true);
    }

    function openEdit(product: Product) {
        if (!canUpdate || sending.current || accessDenied || review.blocked) return;
        if (product.costPrice == null || product.stockQuantity == null || product.safetyStock == null) return;
        setShowCreate(false);
        setEditProduct(product);
        setProductForm({
            sku: product.sku,
            name: product.name,
            englishName: product.englishName ?? '',
            strength: product.strength ?? '',
            dosageForm: product.dosageForm ?? '',
            genericName: product.genericName ?? '',
            nhiCode: product.nhiCode ?? '',
            licenseNumber: product.licenseNumber ?? '',
            description: product.description || '',
            supplierId: product.supplierId || product.supplier?.id || '',
            costPrice: String(product.costPrice),
            retailPrice: String(product.retailPrice),
            safetyStock: String(product.safetyStock),
        });
    }

    function closeModal() {
        setShowCreate(false);
        setEditProduct(null);
        setProductForm(emptyProductForm);
    }

    useEffect(() => {
        if (accessDenied || productId) {
            closeModal();
            setShowImport(false);
            setLabelProduct(null);
            setPackageProductId(null);
        }
    }, [accessDenied, productId]);

    function requestClose() {
        if (!sending.current) closeModal();
    }

    async function saveProduct(e: React.FormEvent) {
        e.preventDefault();
        if (sending.current || saving || accessDenied || review.blocked || (editProduct ? !canUpdate : !canCreate || !showCreate)) return;
        // Omitting an existing supplier retains it. The v1 update contract
        // supports changing the supplier but has no operation to unlink it.
        if (hasSupplier && !productForm.supplierId) {
            alert('請保留原供應商或改選其他供應商。');
            return;
        }
        const payload: Partial<Product> = {
            sku: productForm.sku.trim(),
            name: productForm.name.trim(),
            englishName: productForm.englishName.trim() || (editProduct ? null : undefined),
            strength: productForm.strength.trim() || (editProduct ? null : undefined),
            dosageForm: productForm.dosageForm.trim() || (editProduct ? null : undefined),
            genericName: productForm.genericName.trim() || (editProduct ? null : undefined),
            nhiCode: productForm.nhiCode.trim() || (editProduct ? null : undefined),
            licenseNumber: productForm.licenseNumber.trim() || (editProduct ? null : undefined),
            description: productForm.description.trim() || (editProduct?.description ? '' : undefined),
            supplierId: productForm.supplierId || undefined,
            costPrice: Number(productForm.costPrice),
            retailPrice: Number(productForm.retailPrice),
            safetyStock: Number(productForm.safetyStock),
        };

        const schema = editProduct ? updateProductSchema : createProductSchema;
        if (!schema.shape.body.safeParse(payload).success || (editProduct && !catalogParams.safeParse({ id: editProduct.id }).success)) {
            alert('請確認商品代碼、名稱、價格及其他欄位格式。');
            return;
        }
        const operation = editProduct ? review.edit : review.create;
        if (!operation.begin()) return;
        sending.current = true;
        setSaving(true);

        try {
            if (editProduct) {
                await inventoryApi.updateProduct(editProduct.id, payload);
            } else {
                await inventoryApi.createProduct(payload);
            }
            if (!operation.settle(false)) return;
            closeModal();
            queryClient.invalidateQueries({ queryKey: ['inventory', 'products'] });
        } catch (err) {
            const unknown = createResultUnknown(err);
            if (!operation.settle(unknown)) return;
            const message = !unknown
                ? (err as ApiError).response?.data?.error?.message || '無法保存商品，請確認輸入與權限'
                : editProduct ? '商品變更結果未確認。請核對商品代碼及修改內容，勿重送。'
                    : '商品保存結果未確認，請先以商品代碼查詢，避免重複建立。';
            alert(message);
        } finally {
            sending.current = false;
            if (operation.active.current) setSaving(false);
        }
    }

    const modalTitle = editProduct ? 'Edit Product' : 'Add Product';

    if (productId) return <ProductBatchesView key={productId} productId={productId} onBack={closeBatches} />;

    return (
        <div className="inventory-product-page">
            <header className="page-header product-header">
                <div className="product-heading">
                    <p className="product-eyebrow">INVENTORY / 02</p>
                    <Link to="/inventory?view=workbench">門市庫存工作台</Link>
                    <h1 id="inventory-products-title" className="page-title" tabIndex={-1}>商品庫存</h1>
                    <p className="product-intro">核對單品的帳面庫存、成本、售價與補貨門檻。</p>
                    <p className="product-stock-note">帳面庫存不等於可售量；批號、效期與隔離狀態請查看批次。</p>
                    <p className="page-subtitle">{loading ? '載入商品目錄中…' : productsFailed ? '無法取得商品目錄' : confirmedProducts ? search || filter.lowStock ? `符合條件：${confirmedProducts.total} 項商品` : `共 ${confirmedProducts.total} 項商品` : '載入商品目錄中…'}</p>
                </div>
                <div className="product-toolbar">
                    <form className="product-search" onSubmit={e => { e.preventDefault(); submitSearch(); }}>
                        <label htmlFor="product-search">搜尋品名或 SKU</label>
                        <input id="product-search" className="input-field" type="search" maxLength={120} value={searchDraft} onChange={e => setSearchDraft(e.target.value)} />
                        <button type="submit" className="btn btn-ghost">搜尋</button>
                    </form>
                    <div className="product-filter" role="group" aria-label="庫存篩選">
                        <button type="button" aria-pressed={!filter.lowStock} onClick={() => setLowStock('')}>全部商品</button>
                        <button type="button" aria-pressed={filter.lowStock === 'true'} onClick={() => setLowStock('true')}>低庫存</button>
                    </div>
                    <PlanGate plan="starter" fallback={null}>
                        <button
                            className="btn btn-ghost"
                            onClick={() => exportMutation.mutate()}
                            disabled={exportMutation.isPending}
                        >
                            {exportMutation.isPending ? '匯出中…' : '匯出商品'}
                        </button>
                        <button
                            className="btn btn-ghost"
                            onClick={() => exportInventoryMutation.mutate()}
                            disabled={exportInventoryMutation.isPending}
                        >
                            {exportInventoryMutation.isPending ? '匯出中…' : '匯出庫存'}
                        </button>
                        <button className="btn btn-ghost" disabled={!canAdd} onClick={() => setShowImport(true)}>
                            匯入商品
                        </button>
                    </PlanGate>
                    <button className="btn btn-primary" disabled={!canAdd} onClick={openCreate}><WorkstationIcon name="plus" size={18} /> 新增商品</button>
                </div>
            </header>
            {!showCreate && !editProduct && <CatalogCreationReview {...review.notice}
                key={JSON.stringify([page, filter.lowStock, search, accessDenied, review.edit.blocked])}
                hint={review.edit.blocked ? '請切換到全部商品，依編輯前後的代碼搜尋並核對該筆變更。'
                    : '請切換到全部商品，以原商品代碼搜尋並在第一頁核對品名與售價。'}
                canReview={(review.edit.blocked ? canUpdate : canCreate) && !accessDenied && page === 1 && !filter.lowStock && searchDraft.trim() === search}
                fetching={loading} reload={retryProducts} visibleAt={confirmedProducts ? productsUpdatedAt : undefined} />}
            {!accessDenied && showImport && (
                <ImportProductsModal
                    onClose={() => setShowImport(false)}
                />
            )}
            {!accessDenied && labelProduct && <MedicineLabelDialog product={labelProduct} onClose={() => setLabelProduct(null)} />}

            <div className="table-container product-table-scroll" role="region" aria-label="Products table" tabIndex={0}>
                {loading ? (
                    <div role="status" className="shimmer" style={{ height: '300px' }}>載入商品中…</div>
                ) : productsFailed ? (
                    <div role="alert">
                        <p>{productErrorMessage}</p>
                        <button type="button" className="btn btn-ghost" onClick={() => { void retryProducts(); }}>重試商品查詢</button>
                    </div>
                ) : (
                    <table className="table">
                        <thead>
                            <tr>
                                <th>商品／SKU</th>
                                <th>供應商</th>
                                <th>成本／售價</th>
                                <th>帳面庫存</th>
                                <th>狀態</th>
                                <th style={{ textAlign: 'right' }}>商品操作</th>
                            </tr>
                        </thead>
                        <tbody>
                            {products.length === 0 ? (
                                <tr>
                                    <td className="product-empty" colSpan={6} style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
                                        沒有符合條件的商品
                                    </td>
                                </tr>
                            ) : (
                                products.map((p) => {
                                    const { stockQuantity, safetyStock } = p;
                                    const validQuantity = stockQuantity !== null && Number.isSafeInteger(stockQuantity);
                                    const validThreshold = safetyStock !== null && Number.isSafeInteger(safetyStock) && safetyStock >= 0;
                                    const isLowStock = validQuantity && validThreshold && stockQuantity <= safetyStock;
                                    const needsAttention = !validQuantity || !validThreshold || stockQuantity < 0 || isLowStock;
                                    const stockStatus = !validQuantity ? '帳面量未確認'
                                        : stockQuantity < 0 ? '帳面負數・請對帳'
                                            : stockQuantity === 0 ? '帳面為零'
                                                : !validThreshold ? '門檻未確認'
                                                    : isLowStock ? '低於或等於門檻' : '高於門檻';
                                    return (
                                        <tr key={p.id}>
                                            <td className="product-name">
                                                <div className="product-name-text">{p.name}</div>
                                                <div className="product-sku">{p.sku}</div>
                                                <div className="product-category">分類：{p.category?.name || '未分類'}</div>
                                                {(p.strength || p.dosageForm) && <div className="product-spec">{[p.strength, p.dosageForm].filter(Boolean).join(' · ')}</div>}
                                            </td>
                                            <td className="text-muted product-supplier" data-label="供應商">{p.supplier?.name || '未提供'}</td>
                                            <td className="product-prices" data-label="成本／售價">
                                                <div style={{ fontSize: '13px' }}>
                                                    <span className="text-muted">成本 </span>{p.costPrice == null ? '未提供' : '$' + p.costPrice}
                                                </div>
                                                <div style={{ fontSize: '13px' }}>
                                                    <span className="text-muted">售價: </span>
                                                    <span style={{ color: 'var(--accent)', fontWeight: 600 }}>${p.retailPrice}</span>
                                                </div>
                                            </td>
                                            <td className="product-quantity" data-label="帳面庫存">
                                                <span style={{ fontWeight: 700, color: needsAttention ? 'var(--ws-alert)' : 'var(--text-primary)' }}>
                                                    {validQuantity ? p.stockQuantity : '未確認'}
                                                </span>
                                                <span className="text-muted" style={{ fontSize: '14px', marginLeft: '4px' }}>/ 門檻 {validThreshold ? p.safetyStock : '未確認'}</span>
                                            </td>
                                            <td className="product-status" data-label="補貨狀態">
                                                <span className={`badge ${needsAttention ? 'badge-danger' : 'badge-success'}`}>
                                                    {needsAttention && <WorkstationIcon name="warning" size={15} />} {stockStatus}
                                                </span>
                                            </td>
                                            <td className="product-actions">
                                                <div className="product-actions-group" onKeyDown={event => {
                                                    if (event.key === 'Escape' && actionProductId === p.id) {
                                                        event.preventDefault(); setActionProductId(null);
                                                        document.getElementById(`product-actions-toggle-${p.id}`)?.focus();
                                                    }
                                                }}>
                                                    <button id={`product-actions-toggle-${p.id}`} type="button" className="btn btn-ghost product-actions-toggle"
                                                        aria-label={`商品操作 ${p.name}`} aria-expanded={actionProductId === p.id}
                                                        aria-controls={`product-actions-${p.id}`} onClick={() => setActionProductId(current => current === p.id ? null : p.id)}>
                                                        商品操作 <WorkstationIcon name="down" size={18} />
                                                    </button>
                                                    <div id={`product-actions-${p.id}`} className="product-action-list" hidden={actionProductId !== p.id}>
                                                        <button id={`product-batches-${p.id}`} type="button" className="btn btn-ghost product-batches-button" aria-label={`查看 ${p.name} 的批次`} onClick={() => openBatches(p.id)}>查看批次</button>
                                                        <button type="button" className="btn btn-ghost btn-sm" aria-label={`建立 ${p.name} 的藥品標籤`} onClick={() => setLabelProduct(p)}>建立標籤</button>
                                                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => openEdit(p)} disabled={review.blocked || !canUpdate || p.costPrice == null || !validQuantity || !validThreshold}>編輯</button>
                                                        <button type="button" className="btn btn-ghost product-batches-button" aria-label={`維護 ${p.name} 的包裝對照`} onClick={() => setPackageProductId(p.id)}>包裝對照</button>
                                                    </div>
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                )}
            </div>

            <nav aria-label="Product pagination" className="product-pagination">
                <button type="button" className="btn btn-ghost" disabled={page === 1}
                    onClick={() => setPage((current) => current - 1)}>上一頁</button>
                <span aria-live="polite">{loading ? `第 ${page} 頁（載入中）` : productsFailed ? `第 ${page} 頁（無法取得）` : `第 ${page} 頁，共 ${totalPages} 頁`}</span>
                <button type="button" className="btn btn-ghost" disabled={loading || productsFailed || page >= totalPages}
                    onClick={() => setPage((current) => current + 1)}>下一頁</button>
            </nav>

            {!accessDenied && (showCreate || editProduct) && (
                <div className="modal-overlay" onClick={requestClose}>
                    <div className="modal-content card" onClick={(e) => e.stopPropagation()}>
                        <h2 className="modal-title">{modalTitle}</h2>
                        {review.uncertain && <UnconfirmedCreation />}
                        <form onSubmit={saveProduct} aria-busy={saving}>
                            <fieldset className="login-form" disabled={saving || review.blocked}
                                style={{ margin: 0, border: 0, padding: 0, minWidth: 0 }}>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="product-sku">SKU</label>
                                    <input id="product-sku" className="input-field" required value={productForm.sku}
                                        onChange={(e) => setProductForm({ ...productForm, sku: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="product-name">Name</label>
                                    <input id="product-name" className="input-field" required value={productForm.name}
                                        onChange={(e) => setProductForm({ ...productForm, name: e.target.value })} />
                                </div>
                                <p>藥品識別標籤需填妥下列資料；一般商品可留空。資料應由藥師核對，QR 將使用店內 SKU。</p>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="medicine-english-name">英文商品名</label>
                                    <input id="medicine-english-name" className="input-field" maxLength={120} value={productForm.englishName}
                                        onChange={(e) => setProductForm({ ...productForm, englishName: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="medicine-strength">規格</label>
                                    <input id="medicine-strength" className="input-field" maxLength={40} value={productForm.strength}
                                        onChange={(e) => setProductForm({ ...productForm, strength: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="medicine-dosage-form">劑型</label>
                                    <input id="medicine-dosage-form" className="input-field" maxLength={40} value={productForm.dosageForm}
                                        onChange={(e) => setProductForm({ ...productForm, dosageForm: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="medicine-generic-name">學名</label>
                                    <input id="medicine-generic-name" className="input-field" maxLength={120} value={productForm.genericName}
                                        onChange={(e) => setProductForm({ ...productForm, genericName: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="medicine-nhi-code">健保碼</label>
                                    <input id="medicine-nhi-code" className="input-field" maxLength={40} value={productForm.nhiCode}
                                        onChange={(e) => setProductForm({ ...productForm, nhiCode: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="medicine-license-number">完整藥品許可證字號</label>
                                    <input id="medicine-license-number" className="input-field" maxLength={120} value={productForm.licenseNumber}
                                        onChange={(e) => setProductForm({ ...productForm, licenseNumber: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="product-description">Description</label>
                                    <input id="product-description" className="input-field" value={productForm.description}
                                        onChange={(e) => setProductForm({ ...productForm, description: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="product-supplier">Supplier</label>
                                    <select id="product-supplier" className="input-field" value={productForm.supplierId}
                                        disabled={suppliersLoading || suppliersFailed}
                                        aria-describedby={hasSupplier ? 'product-supplier-note' : undefined}
                                        onChange={(e) => setProductForm({ ...productForm, supplierId: e.target.value })}>
                                        <option value="" disabled={hasSupplier}>No supplier</option>
                                        {selectedSupplierMissing && (
                                            <option value={productForm.supplierId}>{retainedSupplierName}</option>
                                        )}
                                        {suppliers.map((supplier) => (
                                            <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
                                        ))}
                                    </select>
                                    {hasSupplier && <p id="product-supplier-note">此處無法解除現有的供應商連結。</p>}
                                    {suppliersFetching && <p role="status">Loading suppliers...</p>}
                                    {suppliersFailed && (
                                        <div role="alert">
                                            <p>{supplierErrorMessage}</p>
                                            <button type="button" className="btn btn-ghost" disabled={suppliersFetching}
                                                onClick={() => { void retrySuppliers(); }}>Retry suppliers</button>
                                        </div>
                                    )}
                                    {suppliersLoaded && suppliers.length === 0 && <p role="status">No suppliers found</p>}
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="product-costPrice">Cost Price</label>
                                    <input id="product-costPrice" className="input-field" type="number" inputMode="decimal" min="0" max="99999999.9999" step="0.0001" required value={productForm.costPrice}
                                        onChange={(e) => setProductForm({ ...productForm, costPrice: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label" htmlFor="product-retailPrice">Retail Price</label>
                                    <input id="product-retailPrice" className="input-field" type="number" inputMode="decimal" min="0" max="99999999.9999" step="0.0001" required value={productForm.retailPrice}
                                        onChange={(e) => setProductForm({ ...productForm, retailPrice: e.target.value })} />
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Stock Quantity</label>
                                    <output>{editProduct ? editProduct.stockQuantity ?? '未確認' : 0}</output>
                                    <p>庫存由批次進貨與出庫更新；新商品請另行登記批次進貨。</p>
                                </div>
                                <div className="input-group">
                                    <label className="input-label">Safety Stock</label>
                                    <input className="input-field" type="number" min="0" step="1" required value={productForm.safetyStock}
                                        onChange={(e) => setProductForm({ ...productForm, safetyStock: e.target.value })} />
                                </div>
                            </fieldset>
                            <div className="modal-actions">
                                <button type="button" className="btn btn-ghost" disabled={saving} onClick={requestClose}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={saving || review.blocked}>
                                    {saving ? 'Saving...' : editProduct ? 'Save Changes' : 'Create Product'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
            {!accessDenied && packageProductId && <ProductPackagesDialog productId={packageProductId} onClose={() => setPackageProductId(null)} />}
        </div>
    );
}
