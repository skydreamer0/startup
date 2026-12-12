import React from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../hooks/authContext';
import { currentAuthGeneration } from '../api/authSession';
import { useReaderSession } from '../hooks/useReaderSession';
import { planMeets, usePlan } from '../hooks/usePlan';
import { useGuardedRead } from '../hooks/useGuardedRead';
import { currentTaipeiReportMonth } from './Reports/report-month';
import './DashboardPage.css';
import { useQueryClient } from '@tanstack/react-query';
import { dashboardApi } from '../api/dashboard';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from 'recharts';
import DashboardSkeleton from '../components/Skeleton';
import { useToast } from '../components/toastContext';
import PlanGate from '../components/PlanGate';
import { WorkstationIcon } from '../components/WorkstationIcon';

export default function DashboardPage() {
    const { hasPermission } = useAuth();
    const { user, loading, scope } = useReaderSession();
    if (loading || !user) return null;
    const products = hasPermission('read:products');
    const dashboard = hasPermission('read:dashboard');
    const crm = hasPermission('read:crm');
    const analytics = hasPermission('read:analytics');
    return <div className="admin-page dashboard-content">
        <header className="dashboard-heading">
            <p className="dashboard-eyebrow">OPERATIONS / 01</p>
            <h1>營運工作台</h1>
            <p>從收貨草稿開始，或直接核對庫存差異。</p>
        </header>
        {products && <>
            <div className="dashboard-work-grid">
                <nav aria-label="藥局工作" className="dashboard-task-links">
                    <div className="dashboard-panel-heading"><h2>營運流程</h2><span>常用入口</span></div>
                    <div className="dashboard-work-row"><span className="dashboard-step" aria-hidden="true">01</span><div><h3>我的收貨草稿</h3><p>查回尚未過帳的收貨內容。</p></div><Link className="btn btn-primary" to="/receiving">查看我的收貨草稿 <WorkstationIcon name="arrow" size={18} /></Link></div>
                    <div className="dashboard-work-row"><span className="dashboard-step" aria-hidden="true">02</span><div><h3>庫存數量差異</h3><p>比對商品總量與批次實體量，查明差異。</p></div><Link className="btn btn-ghost" to="/inventory/reconciliation?page=1&differenceOnly=true">核對庫存數量差異 <WorkstationIcon name="arrow" size={18} /></Link></div>
                </nav>
                <section className="dashboard-context" aria-labelledby="dashboard-context-heading"><h2 id="dashboard-context-heading">目前工作環境</h2><dl><dt>使用者</dt><dd>{user.fullName || user.email}</dd>{user.roles?.length > 0 && <><dt>角色</dt><dd>{user.roles.join('、')}</dd></>}</dl></section>
            </div>
            <section className="dashboard-inventory-link"><div><h2>商品庫存</h2><p>查閱單品的數量、批次與補貨門檻。</p></div><Link className="btn btn-ghost" to="/inventory?view=workbench">開啟庫存 <WorkstationIcon name="arrow" size={18} /></Link></section>
        </>}
        {dashboard || crm || analytics
            ? <DashboardReports key={scope} readerScope={scope} actorId={user.id}
                canReadDashboard={dashboard} canReadCrm={crm} canReadAnalytics={analytics} canReadProducts={products} />
            : !products && <p role="status">目前帳號沒有可在工作台開啟的作業。</p>}
    </div>;
}

function useDashboardRead<T>(queryKey: readonly unknown[], permitted: boolean, load: () => Promise<T>) {
    const query = useGuardedRead({ queryKey, enabled: permitted, queryFn: load, gcTime: 0, retry: false });
    return {
        // Never surface a previous result while recovering from a denied read.
        data: permitted && !query.isError ? query.data : undefined,
        pending: permitted && query.isLoading,
        refreshing: permitted && query.isFetching,
        failed: permitted && query.isError,
    };
}

function DashboardReports({ actorId, readerScope, canReadDashboard, canReadCrm, canReadAnalytics, canReadProducts }: {
    actorId: string; readerScope: string; canReadDashboard: boolean; canReadCrm: boolean; canReadAnalytics: boolean; canReadProducts: boolean;
}) {
    const plan = usePlan(canReadAnalytics);
    const basic = canReadAnalytics && planMeets(plan.data?.plan, 'starter');
    const pro = canReadAnalytics && planMeets(plan.data?.plan, 'pro');
    const [period, setPeriod] = React.useState(currentTaipeiReportMonth);
    const scope = ['dashboard', actorId, currentAuthGeneration()] as const;
    const key = (report: string) => [...scope, report, { readerScope, period, canReadCrm, canReadDashboard, canReadAnalytics, canReadProducts, basic, pro }];
    const queryClient = useQueryClient();
    const toast = useToast();

    const kpiRead = useDashboardRead(key('kpis'), canReadDashboard, () => dashboardApi.getKPIs(canReadCrm));
    const crmRead = useDashboardRead(key('crm'), canReadCrm, dashboardApi.getCrmMetrics);
    const analyticsRead = useDashboardRead(key('analytics'), basic, () => dashboardApi.getAnalyticsKpis(period));
    const trendRead = useDashboardRead(key('trends'), basic, () => dashboardApi.getAnalyticsTrends(period));
    const bonusRead = useDashboardRead(key('bonus-gate'), pro, () => dashboardApi.getBonusGate(period));
    const heatmapRead = useDashboardRead(key('heatmap'), pro, () => dashboardApi.getHeatmap(period));
    const forecastRead = useDashboardRead(key('reorder-forecast'), pro && canReadProducts, () => dashboardApi.getReorderForecast(8));
    const kpis = kpiRead.data;
    const crm = crmRead.data;
    const analytics = analyticsRead.data;
    const trends = trendRead.data;
    const bonusGate = bonusRead.data;
    const heatmap = heatmapRead.data;
    const reorderForecast = forecastRead.data;
    const readFailed = (canReadAnalytics && plan.isError) || [kpiRead, crmRead, analyticsRead, trendRead, bonusRead, heatmapRead, forecastRead].some(read => read.failed);

    function handleRefresh() {
        if (canReadAnalytics && plan.isError) void plan.refetch();
        const month = currentTaipeiReportMonth();
        if (month !== period) setPeriod(month);
        else void queryClient.invalidateQueries({ queryKey: scope });
        toast.info('正在更新營運資料…');
    }

    if (kpiRead.pending) {
        return <DashboardSkeleton />;
    }

    return (
        <section aria-labelledby="dashboard-reports-heading">
            <header className="page-header">
                <div>
                    <h2 className="page-title" id="dashboard-reports-heading">Operations Overview</h2>
                    {basic && <p className="page-subtitle">營運試算月份 {period}（台北時間）</p>}
                </div>
                <div className="flex gap-12">
                    <button className="btn btn-primary" onClick={handleRefresh}>Refresh Data</button>
                </div>
            </header>

            {readFailed && <p role="alert">部分營運資料讀取失敗，已隱藏相關內容。請確認權限或連線後重新整理。</p>}
            {/* ── KPI Cards Grid ── */}
            <div className="stat-grid stagger-fade">
                {kpis && <div className="stat-card card">
                    <div className="stat-header">
                        <span className="stat-label">Lifetime Revenue</span>
                        <div className="stat-icon" style={{ color: 'var(--accent)', background: 'var(--accent-subtle)' }}><WorkstationIcon name="chart" /></div>
                    </div>
                    <div className="stat-value price-lg">
                        ${kpis?.revenue.totalLifetime.toLocaleString() ?? 0}
                    </div>
                </div>}

                {kpis && <div className="stat-card card">
                    <div className="stat-header">
                        <span className="stat-label">Total Customers</span>
                        <div className="stat-icon" style={{ color: 'var(--success)', background: 'var(--success-bg)' }}><WorkstationIcon name="users" /></div>
                    </div>
                    <div className="stat-value price-lg">
                        {kpis?.customers.total ?? 0}
                    </div>
                    <div className="text-sm text-muted">
                        <span className="text-accent">{kpis?.customers.newThisMonth ?? 0}</span> new this month
                    </div>
                </div>}

                {bonusGate && <div className="stat-card card">
                    <div className="stat-header">
                        <span className="stat-label">獎金門檻試算</span>
                        <div className="stat-icon" style={{ color: 'var(--accent)', background: 'var(--accent-subtle)' }}>
                            <WorkstationIcon name="chart" />
                        </div>
                    </div>
                    <div className="flex" style={{ flexWrap: 'wrap', gap: '1rem', marginTop: '0.5rem' }}>
                        <div>
                            <div className="metric-value font-mono price-md">{bonusGate.grossMarginPct}%</div>
                            <div className="text-xs text-muted">毛利率 ≥ 30%</div>
                        </div>
                        <div>
                            <div className="metric-value font-mono price-md">{bonusGate.cccDays} 天</div>
                            <div className="text-xs text-muted">CCC ≤ 30 天</div>
                        </div>
                    </div>
                    <div className="text-sm mt-2 font-semibold">
                        <span>{bonusGate.gatePass ? '已達試算門檻' : '未達試算門檻'}</span>
                        {bonusGate.gatePass && <div>預估獎金池 {bonusGate.estimatedBonusPool.toLocaleString()} 元</div>}
                    </div>
                    <p className="text-sm text-muted">毛利按交易售價與商品目前進價回算。現金轉換週期（CCC）目前試算預設 22 天。</p>
                    <p className="text-sm">達標不代表獎金已核准或發放。</p>
                </div>}

                {analytics && <div className="stat-card card">
                    <div className="stat-header">
                        <span className="stat-label">顧客終身價值（LTV）試算</span>
                        <div className="stat-icon" style={{ color: 'var(--chart-5)', background: 'rgba(139, 92, 246, 0.08)' }}><WorkstationIcon name="chart" /></div>
                    </div>
                    <div className="stat-value price-lg">
                        ${analytics?.ltv_twd?.toLocaleString() ?? 0}
                    </div>
                    <div className="text-sm text-muted price">
                        獲客成本（CAC） ${analytics.cac_twd.toLocaleString()}
                    </div>
                    <p className="text-sm text-muted">以平均訂單金額 × 3.5 × 毛利率估算。毛利率依商品目前進價回算。</p>
                </div>}

                {kpis && <div className="stat-card card">
                    <div className="stat-header">
                        <span className="stat-label">Inventory Alerts</span>
                        <div className="stat-icon" style={{ color: 'var(--danger)', background: 'var(--danger-bg)' }}><WorkstationIcon name="warning" /></div>
                    </div>
                    <div className="stat-value price-lg" style={{ color: (kpis?.inventory.lowStockCount ?? 0) > 0 ? 'var(--danger)' : 'var(--success)' }}>
                        {kpis?.inventory.lowStockCount ?? 0}
                    </div>
                    <div className="text-sm text-muted">SKUs below safety stock</div>
                </div>}
            </div>

            {/* ── KPI Trend Chart (starter+) ── */}
            <PlanGate plan="starter" fallback={null}>
            {trends && trends.length > 0 && (
                <section className="card section-card" style={{ marginBottom: 32 }}>
                    <h3 className="section-title">
                        <span className="section-icon"><WorkstationIcon name="chart" /></span> KPI 6-Month Trend
                    </h3>
                    <p className="text-sm text-muted">各月毛利率依商品目前進價回算，進價異動會改變歷史試算值。</p>
                    <div style={{ width: '100%', height: 300 }}>
                        <ResponsiveContainer>
                            <AreaChart data={trends} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
                                <defs>
                                    <linearGradient id="gradMargin" x1="0" y1="0" x2="0" y2="1">
                                        <stop offset="5%" stopColor="#10b981" stopOpacity={0.3} />
                                        <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                                    </linearGradient>
                                    <linearGradient id="gradAov" x1="0" y1="0" x2="0" y2="1">
                                        <stop offset="5%" stopColor="#8b5cf6" stopOpacity={0.3} />
                                        <stop offset="95%" stopColor="#8b5cf6" stopOpacity={0} />
                                    </linearGradient>
                                </defs>
                                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                                <XAxis dataKey="period" stroke="var(--text-muted)" fontSize={12} />
                                <YAxis yAxisId="left" stroke="var(--text-muted)" fontSize={12} domain={[0, 100]} />
                                <YAxis yAxisId="right" orientation="right" stroke="#8b5cf6" fontSize={12} />
                                <Tooltip
                                    contentStyle={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '10px', color: 'var(--text-primary)' }}
                                    labelStyle={{ color: 'var(--text-muted)', marginBottom: '4px' }}
                                />
                                <Legend wrapperStyle={{ fontSize: '12px', color: 'var(--text-muted)' }} />
                                <Area yAxisId="left" type="monotone" dataKey="gross_margin_pct" name="毛利率試算 (%)" stroke="#10b981" fillOpacity={1} fill="url(#gradMargin)" strokeWidth={2} />
                                <Area yAxisId="right" type="monotone" dataKey="aov_twd" name="AOV ($)" stroke="#8b5cf6" fillOpacity={1} fill="url(#gradAov)" strokeWidth={2} />
                            </AreaChart>
                        </ResponsiveContainer>
                    </div>
                </section>
            )}
            </PlanGate>

            {/* ── Secondary Sections ── */}
            <div className="dashboard-grid-main">

                {/* CRM & Customer Health */}
                {crm && <section className="card section-card">
                    <h3 className="section-title">
                        <span className="section-icon"><WorkstationIcon name="chart" /></span> Customer Health Metrics
                    </h3>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 20 }}>
                        <div className="metric-box">
                            <div className="stat-label">每位顧客平均累計消費</div>
                            <div className="metric-value price" style={{ color: 'var(--accent-text)' }}>
                                ${crm?.averageLTV.toLocaleString() ?? 0}
                            </div>
                        </div>
                        <div className="metric-box">
                            <div className="stat-label">90d Churn Risk</div>
                            <div className="metric-value tabular" style={{ color: (crm?.churnRate90d ?? 0) > 20 ? 'var(--danger)' : 'var(--warning)' }}>
                                {crm?.churnRate90d ?? 0}%
                            </div>
                        </div>
                        <div className="metric-box">
                            <div className="stat-label">Repurchase Rate</div>
                            <div className="metric-value tabular" style={{ color: (crm?.repurchaseRate ?? 0) > 30 ? 'var(--success)' : 'var(--warning)' }}>
                                {crm?.repurchaseRate ?? 0}%
                            </div>
                        </div>
                        {analytics && <div className="metric-box">
                            <div className="stat-label">Average Order Value (AOV)</div>
                            <div className="metric-value price" style={{ color: 'var(--success)' }}>
                                ${analytics.aov_twd.toLocaleString()}
                            </div>
                        </div>}
                    </div>
                </section>}

                {/* Supply Chain Stats */}
                {kpis && <section className="card section-card">
                    <h3 className="section-title"><WorkstationIcon name="shop" /> Supply Chain</h3>
                    <div className="flex flex-col gap-16">
                        <div className="supply-row">
                            <span className="stat-label">Total SKUs</span>
                            <span className="font-semibold tabular">{kpis?.inventory.totalProducts ?? 0}</span>
                        </div>
                        <div className="supply-row">
                            <span className="stat-label">Avg. Delivery Rate</span>
                            {kpis?.suppliers.avgDeliveryReliability == null ? (
                                <span className="text-muted tabular">--</span>
                            ) : (
                                <span className="badge badge-success tabular" style={{ background: kpis.suppliers.avgDeliveryReliability >= 95 ? 'rgba(16, 185, 129, 0.1)' : 'rgba(245, 158, 11, 0.1)' }}>
                                    {kpis.suppliers.avgDeliveryReliability}%
                                </span>
                            )}
                        </div>
                        <div className="supply-row">
                            <span className="stat-label">Avg. Defect Rate</span>
                            {kpis?.suppliers.avgDefectRate == null ? (
                                <span className="text-muted tabular">--</span>
                            ) : (
                                <span className="badge tabular" style={{ background: kpis.suppliers.avgDefectRate > 2 ? 'rgba(239, 68, 68, 0.1)' : 'rgba(16, 185, 129, 0.1)', color: kpis.suppliers.avgDefectRate > 2 ? '#ef4444' : '#10b981' }}>
                                    {kpis.suppliers.avgDefectRate}%
                                </span>
                            )}
                        </div>
                    </div>
                </section>}

                {/* Sales Activity Heatmap */}
                {heatmap && <section className="card section-card" style={{ gridColumn: '1 / -1' }}>
                    <h3 className="section-title">
                        <span className="section-icon"><WorkstationIcon name="chart" /></span> Sales Activity Heatmap
                    </h3>
                    <p className="text-muted text-sm mb-4">Concentration of orders by day of week and hour of day.</p>
                    <div className="heatmap-container" style={{ overflowX: 'auto', paddingBottom: '1rem' }}>
                        <div style={{ display: 'grid', gridTemplateColumns: 'min-content repeat(24, 1fr)', gap: '4px', minWidth: '800px' }}>
                            {/* Header row (hours) */}
                            <div />
                            {Array.from({ length: 24 }).map((_, h) => (
                                <div key={h} className="text-xs text-center text-muted" style={{ width: '2rem' }}>
                                    {h}
                                </div>
                            ))}

                            {/* Data rows (days) */}
                            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((dayName, d) => (
                                <React.Fragment key={d}>
                                    <div className="text-sm fw-medium text-right pe-2" style={{ alignSelf: 'center' }}>{dayName}</div>
                                    {Array.from({ length: 24 }).map((_, h) => {
                                        const cellData = heatmap?.find((c) => c.weekday === d && c.hour === h);
                                        const count = cellData?.orderCount || 0;
                                        // Calculate opacity based on count (rough heuristic: max ~10 orders/hour for full opacity)
                                        const opacity = count === 0 ? 0.05 : Math.min(0.2 + (count / 10) * 0.8, 1);

                                        return (
                                            <div
                                                key={`${d}-${h}`}
                                                title={`${dayName} ${h}:00 - ${count} orders ($${cellData?.revenue || 0})`}
                                                style={{
                                                    height: '2rem',
                                                    backgroundColor: `rgba(139, 92, 246, ${opacity})`,
                                                    borderRadius: '4px',
                                                    cursor: 'pointer',
                                                    border: count === 0 ? '1px solid var(--border)' : 'none'
                                                }}
                                            />
                                        );
                                    })}
                                </React.Fragment>
                            ))}
                        </div>
                        {/* Legend */}
                        <div className="flex gap-4 mt-4 text-xs text-muted justify-end items-center">
                            <span>Less</span>
                            <div style={{ display: 'flex', gap: '4px' }}>
                                {[0.05, 0.3, 0.5, 0.8, 1].map((op, i) => (
                                    <div key={i} style={{ width: '1rem', height: '1rem', backgroundColor: `rgba(139, 92, 246, ${op})`, borderRadius: '2px', border: i === 0 ? '1px solid var(--border)' : 'none' }} />
                                ))}
                            </div>
                            <span>More</span>
                        </div>
                    </div>
                </section>}
            </div>

            {/* ── Bottom Row: Low-stock & Interactions ── */}
            <div className="dashboard-grid-half">

                {/* AI Reorder Forecast */}
                {reorderForecast && <PlanGate plan="pro" fallback={null}>
                    <section className="card section-card">
                        <h3 className="section-title" style={{ color: 'var(--danger)' }}>商品主檔補貨預估</h3>
                        <p className="text-muted text-sm">
                            依最近 30 天的已完成訂單估算。主檔數量未扣除保留、隔離、封存與過期庫存，採購前請回庫存工作台核對本店可售量。
                        </p>
                        {reorderForecast.length === 0 ? (
                            <div className="empty-state">
                                <div className="empty-state-icon">OK</div>
                                <div className="empty-state-title">目前沒有符合預估門檻的商品</div>
                                <div className="empty-state-text">尚未核對本店可售量。</div>
                            </div>
                        ) : (
                            <div className="table-container">
                                <table className="table">
                                    <thead>
                                        <tr>
                                            <th>Product</th>
                                            <th>主檔數量／安全量</th>
                                            <th>Velocity</th>
                                            <th>Urgency</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {reorderForecast.map((item) => (
                                            <tr key={item.productId}>
                                                <td className="font-semibold">{item.name}</td>
                                                <td className="tabular" style={{ color: item.stockQuantity <= item.safetyStock ? 'var(--danger)' : 'var(--text-primary)', fontWeight: 700 }}>
                                                    {item.stockQuantity} / {item.safetyStock}
                                                </td>
                                                <td className="tabular">{item.dailySalesVelocity}/day</td>
                                                <td>
                                                    <span className="badge" style={{
                                                        background: item.urgency === 'THIS_WEEK' ? 'rgba(239, 68, 68, 0.1)' : item.urgency === 'SOON' ? 'rgba(245, 158, 11, 0.1)' : 'rgba(16, 185, 129, 0.1)',
                                                        color: item.urgency === 'THIS_WEEK' ? '#ef4444' : item.urgency === 'SOON' ? '#f59e0b' : '#10b981',
                                                    }}>
                                                        {item.urgency === 'THIS_WEEK' ? 'This week' : item.urgency === 'SOON' ? 'Soon' : 'OK'}
                                                    </span>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                </PlanGate>}

                {/* Interactions */}
                {kpis && <section className="card section-card">
                    <h3 className="section-title"><WorkstationIcon name="time" /> Recent Interactions</h3>
                    <div className="flex flex-col gap-12">
                        {!canReadCrm || !kpis.interactionsReadable ? (
                            <p role="status">目前帳號沒有顧客互動紀錄的檢視權限。</p>
                        ) : crmRead.failed ? (
                            <p role="status">無法確認顧客資料權限，已隱藏互動紀錄。</p>
                        ) : !crm || crmRead.refreshing || kpiRead.refreshing ? (
                            <p role="status">正在確認顧客資料權限…</p>
                        ) : kpis.recentInteractions.length === 0 ? (
                            <div className="empty-state">
                                <div className="empty-state-icon"><WorkstationIcon name="info" /></div>
                                <div className="empty-state-title">No Activity</div>
                                <div className="empty-state-text">No recent customer interactions recorded.</div>
                            </div>
                        ) : (
                            kpis.recentInteractions.map((i) => (
                                <div key={i.id} className="interaction-item">
                                    <div className="interaction-avatar">
                                        <WorkstationIcon name={i.type === 'STORE_VISIT' ? 'shop' : i.type === 'LINE_MESSAGE' ? 'message' : 'info'} />
                                    </div>
                                    <div>
                                        <div className="font-semibold">{i.customer?.name}</div>
                                        <div className="text-sm text-muted">{i.content || i.type}</div>
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </section>}
            </div>
        </section>
    );
}
