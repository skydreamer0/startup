import { useReaderFocusReveal } from '../useReaderFocusReveal';
import '../ReaderControls.css';
import { currentTaipeiReportMonth } from '../Reports/report-month';
import { useState } from 'react';
import { useReaderSession } from '../../hooks/useReaderSession';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import { readProductAbcV1, readSupplierRankingV1 } from '../../api/contract-client.generated';
import {
    analyticsPeriod, productAbcResult, readCustomerWire, supplierRankingResult,
} from '../../../../packages/contracts/src/v1/customer';
import ReportReadNotice, { isReportAccessDenied } from '../../components/ReportReadNotice';

type AbcQuadrant = 'star' | 'cash_cow' | 'hidden_gem' | 'underperformer';

interface AbcProduct {
    id: string;
    name: string;
    sku: string;
    categoryName: string | null;
    supplierName: string | null;
    totalRevenue: number;
    totalQuantity: number;
    marginPct: number;
    quadrant: AbcQuadrant;
}

interface AbcResult {
    summary: Record<AbcQuadrant, number>;
    medianRevenue: number;
    medianMargin: number;
    products: AbcProduct[];
}

interface RankedSupplier {
    id: string;
    name: string;
    totalRevenue: number;
    revenueShare: number;
    avgMarginPct: number;
    deliveryReliability: number | null;
    defectRate: number | null;
    compositeScore: number;
    productCount: number;
}

const QUADRANT_CONFIG: Record<AbcQuadrant, { label: string; icon: string; badge: string; iconColor: string; iconBg: string }> = {
    star: { label: 'Stars', icon: '⭐', badge: 'badge-success', iconColor: 'var(--success)', iconBg: 'var(--success-bg)' },
    cash_cow: { label: 'Cash Cows', icon: '🐄', badge: 'badge-info', iconColor: 'var(--info)', iconBg: 'var(--info-bg)' },
    hidden_gem: { label: 'Hidden Gems', icon: '💎', badge: 'badge-warning', iconColor: 'var(--chart-5)', iconBg: 'rgba(139, 92, 246, 0.08)' },
    underperformer: { label: 'Underperformers', icon: '⚠️', badge: 'badge-danger', iconColor: 'var(--danger)', iconBg: 'var(--danger-bg)' },
};

const QUADRANT_DESCRIPTIONS: Record<AbcQuadrant, string> = {
    star: 'High Revenue, High Margin',
    cash_cow: 'High Revenue, Low Margin',
    hidden_gem: 'Low Revenue, High Margin',
    underperformer: 'Low Revenue, Low Margin',
};

export default function InventoryAnalyticsPage() {
    const readerFocus = useReaderFocusReveal();
    const [activeTab, setActiveTab] = useState<'products' | 'suppliers'>('products');
    const [period, setPeriod] = useState(currentTaipeiReportMonth);

    const { user, loading, scope } = useReaderSession();
    const can = (permission: string) => !loading && Boolean(user?.permissions.includes(permission));
    const canReadMargin = can('read:analytics') && can('read:reports');
    const canReadProducts = canReadMargin && can('read:products');
    const canReadSuppliers = canReadMargin && can('read:suppliers');

    const abcQuery = useGuardedRead({
        enabled: canReadProducts,
        queryKey: ['analytics', 'product-abc', period, scope],
        queryFn: async ({ signal }) => {
            const params = analyticsPeriod.parse({ period });
            const res = await readProductAbcV1({ signal, params });
            const rows = readCustomerWire(productAbcResult, res).data satisfies AbcResult;
            // Older servers can include supplier names in the product ranking.
            return canReadSuppliers ? rows : { ...rows, products: rows.products.map(row => ({ ...row, supplierName: null })) };
        },
    });

    const supplierQuery = useGuardedRead({
        enabled: canReadSuppliers,
        queryKey: ['analytics', 'supplier-ranking', period, scope],
        queryFn: async ({ signal }) => {
            const params = analyticsPeriod.parse({ period });
            const res = await readSupplierRankingV1({ signal, params });
            return readCustomerWire(supplierRankingResult, res).data satisfies RankedSupplier[];
        },
    });

    const abcData = !canReadProducts || isReportAccessDenied(abcQuery.error) ? undefined : abcQuery.data;
    const supplierData = !canReadSuppliers || isReportAccessDenied(supplierQuery.error) ? undefined : supplierQuery.data;

    function scorebadge(score: number) {
        if (score >= 80) return 'badge-success';
        if (score >= 60) return 'badge-info';
        return 'badge-danger';
    }

    return (
        <div {...readerFocus} className="admin-reader-page">
            <header className="page-header">
                <div>
                    <h1 className="page-title">Inventory Analytics</h1>
                    <p className="page-subtitle">Product performance and supplier evaluation</p>
                </div>
                <div className="reader-toolbar">
                    <input
                        type="month"
                        aria-label="台北營業月"
                        className="input-field"
                        value={period}
                        onChange={(e) => setPeriod(e.target.value)}
                        style={{ width: 200 }}
                    />
                </div>
            </header>

            <section role="note" aria-label="目前成本估算，非歷史實際毛利" className="card" style={{ padding: 16, marginBottom: 20 }}>
                <strong>商品分群與供應商排行使用目前成本估算</strong>
                <p style={{ marginTop: 8, lineHeight: 1.6 }}>
                    依台北時間的建單月份篩選已完成訂單。收入取明細數量與單價，成本取商品目前進價。
                    調整進價會改變過往月份的毛利率、分群與排行。
                    這裡未核對原付款、折扣分攤、退款或出庫成本，請勿用於日結或核發獎金。
                </p>
            </section>

            {/* ── Tab Switcher ── */}
            <div className="flex gap-8" style={{ marginBottom: 28, flexWrap: 'wrap' }}>
                <button
                    className={`btn ${activeTab === 'products' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setActiveTab('products')}
                >
                    📦 ABC Product Analysis
                </button>
                <button
                    className={`btn ${activeTab === 'suppliers' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setActiveTab('suppliers')}
                >
                    🏢 Supplier Ranking
                </button>
            </div>

            {/* ══════════ Products Tab ══════════ */}
            {activeTab === 'products' && !canReadProducts && !loading &&
                <p role="alert">商品分析需要分析、報表及商品讀取權限。</p>}
            {activeTab === 'suppliers' && !canReadSuppliers && !loading &&
                <p role="alert">供應商排行需要分析、報表及供應商讀取權限。</p>}
            {activeTab === 'products' && canReadProducts && (
                <div className="space-y-24">
                    <ReportReadNotice label="商品分析" isError={abcQuery.isError} error={abcQuery.error}
                        hasData={abcData !== undefined} isFetching={abcQuery.isFetching} onRetry={() => { void abcQuery.refetch({ cancelRefetch: false }); }} />
                    {abcQuery.isLoading ? (
                        <div className="stat-grid stagger-fade">
                            {[...Array(4)].map((_, i) => (
                                <div key={i} className="skeleton-card">
                                    <div className="skeleton skeleton-text" />
                                    <div className="skeleton" style={{ height: 30, width: '50%' }} />
                                    <div className="skeleton skeleton-text-sm" />
                                </div>
                            ))}
                        </div>
                    ) : abcData === undefined ? null : (
                        <>
                            {/* Quadrant KPI Cards */}
                            <div className="stat-grid stagger-fade">
                                {(['star', 'cash_cow', 'hidden_gem', 'underperformer'] as const).map((q) => {
                                    const cfg = QUADRANT_CONFIG[q];
                                    return (
                                        <div key={q} className="stat-card">
                                            <div className="stat-header">
                                                <span className="stat-label">{cfg.icon} {cfg.label}</span>
                                                <div className="stat-icon" style={{ color: cfg.iconColor, background: cfg.iconBg }}>{cfg.icon}</div>
                                            </div>
                                            <div className="stat-value">{abcData?.summary[q] || 0}</div>
                                            <div className="text-sm text-muted">{QUADRANT_DESCRIPTIONS[q]}</div>
                                        </div>
                                    );
                                })}
                            </div>

                            {/* Product Performance Table */}
                            <div className="card section-card">
                                <h3 className="section-title">
                                    <span className="section-icon">📊</span> Product Performance Matrix
                                </h3>
                                <p className="text-muted text-sm" style={{ marginTop: -12, marginBottom: 20 }}>
                                    Median Revenue: ${abcData?.medianRevenue?.toLocaleString() ?? 0} | Median Margin（估算）: {abcData?.medianMargin ?? 0}%
                                </p>

                                <div className="table-container reader-table-scroll" role="region" aria-label="商品分析表" tabIndex={0}>
                                    <table className="table">
                                        <thead>
                                            <tr>
                                                <th>Product</th>
                                                <th>Category / Supplier</th>
                                                <th>Quadrant</th>
                                                <th style={{ textAlign: 'right' }}>Units Sold</th>
                                                <th style={{ textAlign: 'right' }}>Revenue</th>
                                                <th style={{ textAlign: 'right' }}>Margin %（估算）</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {abcData?.products.map((p) => {
                                                const quad = QUADRANT_CONFIG[p.quadrant];
                                                return (
                                                    <tr key={p.id}>
                                                        <td>
                                                            <div className="font-semibold">{p.name}</div>
                                                            <div className="text-sm text-muted" style={{ fontFamily: 'monospace' }}>{p.sku}</div>
                                                        </td>
                                                        <td>
                                                            <div className="text-sm">{p.categoryName || '—'}</div>
                                                            <div className="text-sm text-muted">{(canReadSuppliers && p.supplierName) || '—'}</div>
                                                        </td>
                                                        <td>
                                                            <span className={`badge ${quad.badge}`}>
                                                                {quad.icon} {quad.label}
                                                            </span>
                                                        </td>
                                                        <td style={{ textAlign: 'right' }}>{p.totalQuantity}</td>
                                                        <td style={{ textAlign: 'right', fontFamily: 'monospace' }}>${p.totalRevenue.toLocaleString()}</td>
                                                        <td style={{ textAlign: 'right', fontWeight: 700 }}>{p.marginPct}%</td>
                                                    </tr>
                                                );
                                            })}
                                            {abcData?.products.length === 0 && (
                                                <tr>
                                                    <td colSpan={6}>
                                                        <div className="empty-state">
                                                            <div className="empty-state-icon">📦</div>
                                                            <div className="empty-state-title">No Data</div>
                                                            <div className="empty-state-text">No product data for this period.</div>
                                                        </div>
                                                    </td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </>
                    )}
                </div>
            )}

            {/* ══════════ Suppliers Tab ══════════ */}
            {activeTab === 'suppliers' && canReadSuppliers && (
                <div className="space-y-24">
                    <ReportReadNotice label="供應商排行" isError={supplierQuery.isError} error={supplierQuery.error}
                        hasData={supplierData !== undefined} isFetching={supplierQuery.isFetching} onRetry={() => { void supplierQuery.refetch({ cancelRefetch: false }); }} />
                    {supplierQuery.isLoading ? (
                        <div className="card section-card">
                            <div className="skeleton skeleton-title" />
                            <div className="skeleton skeleton-subtitle" style={{ marginBottom: 20 }} />
                            <div className="skeleton skeleton-chart" style={{ height: 200 }} />
                        </div>
                    ) : supplierData === undefined ? null : (
                        <div className="card section-card">
                            <h3 className="section-title">
                                <span className="section-icon">🏆</span> Supplier Performance Ranking
                            </h3>
                            <p className="text-muted text-sm" style={{ marginTop: -12, marginBottom: 20 }}>
                                Ranked by Composite Score (Revenue 40%, Margin 30%, Reliability 20%, Defect 10%).
                            </p>

                            <div className="table-container reader-table-scroll" role="region" aria-label="供應商排行表" tabIndex={0}>
                                <table className="table">
                                    <thead>
                                        <tr>
                                            <th style={{ width: 60 }}>Rank</th>
                                            <th>Supplier</th>
                                            <th style={{ textAlign: 'right' }}>Products</th>
                                            <th style={{ textAlign: 'right' }}>Revenue</th>
                                            <th style={{ textAlign: 'right' }}>Share</th>
                                            <th style={{ textAlign: 'right' }}>Avg Margin（估算）</th>
                                            <th style={{ textAlign: 'right' }}>Reliability</th>
                                            <th style={{ textAlign: 'right' }}>Score</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {supplierData?.map((s, index) => (
                                            <tr key={s.id}>
                                                <td style={{ textAlign: 'center', fontSize: 16 }}>
                                                    {index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : `#${index + 1}`}
                                                </td>
                                                <td>
                                                    <div className="font-semibold">{s.name}</div>
                                                </td>
                                                <td style={{ textAlign: 'right' }}>{s.productCount}</td>
                                                <td style={{ textAlign: 'right', fontFamily: 'monospace' }}>${s.totalRevenue.toLocaleString()}</td>
                                                <td style={{ textAlign: 'right' }}>{s.revenueShare}%</td>
                                                <td style={{ textAlign: 'right' }}>{s.avgMarginPct}%</td>
                                                <td style={{ textAlign: 'right' }}>{s.deliveryReliability ? `${s.deliveryReliability}%` : '—'}</td>
                                                <td style={{ textAlign: 'right' }}>
                                                    <span className={`badge ${scorebadge(s.compositeScore)}`} style={{ fontSize: 13, fontWeight: 700 }}>
                                                        {s.compositeScore}
                                                    </span>
                                                </td>
                                            </tr>
                                        ))}
                                        {supplierData?.length === 0 && (
                                            <tr>
                                                <td colSpan={8}>
                                                    <div className="empty-state">
                                                        <div className="empty-state-icon">🏢</div>
                                                        <div className="empty-state-title">No Data</div>
                                                        <div className="empty-state-text">No supplier data found for this period.</div>
                                                    </div>
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
