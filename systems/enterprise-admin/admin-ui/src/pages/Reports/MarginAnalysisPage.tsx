import PostedMargin from './PostedMargin';
import { usePostedMode } from './usePostedMode';
import { useReaderFocusReveal } from '../useReaderFocusReveal';
import '../ReaderControls.css';
import { useGuardedRead } from '../../hooks/useGuardedRead';
import ReportReadNotice, { isReportAccessDenied } from '../../components/ReportReadNotice';
import { useState } from 'react';
import { currentTaipeiReportMonth } from './report-month';
import { useQueryClient } from '@tanstack/react-query';
import { reportsApi, MarginAnalysis } from '../../api/reports';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';

export default function MarginAnalysisPage() {
    const readerFocus = useReaderFocusReveal();
    const [period, setPeriod] = useState(currentTaipeiReportMonth);
    const queryClient = useQueryClient();
    const posted = usePostedMode();

    const { data, isLoading, isError, error, isFetching, refetch } = useGuardedRead<MarginAnalysis>({
        enabled: !posted.active,
        queryKey: ['reports', 'margin', period],
        queryFn: ({ signal }) => reportsApi.getMarginAnalysis(period, signal),
    });

    const { data: trend, isError: trendIsError, error: trendError, isLoading: trendIsLoading, isFetching: trendIsFetching, refetch: refetchTrend } = useGuardedRead({
        enabled: !posted.active,
        queryKey: ['reports', 'margin-trend', period],
        queryFn: ({ signal }) => reportsApi.getMarginTrend(period, signal),
    });

    if (posted.active) return <div {...readerFocus} className="admin-page report-page admin-reader-page margin-report-page">
        {posted.switcher}
        <PostedMargin period={period} onPeriod={setPeriod} initialSort={'margin'} />
    </div>;

    const estimateNotice = (
        <section role="note" aria-label="目前成本估算，非歷史實際毛利" className="card" style={{ padding: '16px', marginBottom: '24px' }}>
            <strong>目前成本估算，非歷史實際毛利</strong>
            <p style={{ margin: '8px 0', lineHeight: 1.5 }}>舊訂單缺少成交時成本快照時，無法還原歷史實際毛利。折扣分攤與退款尚未完成對帳。</p>
            <details>
                <summary>查看毛利估算來源與限制</summary>
                <ul style={{ paddingLeft: '20px', lineHeight: 1.6 }}>
                    <li>收入以已完成訂單明細的數量 × 成交單價計算，非折扣／退款對帳後的淨實收。</li>
                    <li>成本以明細數量 × 商品目前成本估算，未使用成交時成本快照；商品成本變更會影響過往月份的估算。</li>
                    <li>毛利、毛利率、貢獻比例與六個月趨勢均依此估算，勿作歷史實際毛利或已完成財務對帳的依據。</li>
                </ul>
            </details>
        </section>
    );

    const reportHasError = isError || data === null;
    const trendHasError = trendIsError || trend === null;
    const reportNotice = <ReportReadNotice label="毛利報表" isError={reportHasError} error={error}
        hasData={data != null} isFetching={isFetching} onRetry={() => { void refetch({ cancelRefetch: false }); }} />;

    if (reportHasError && (data == null || isReportAccessDenied(error))) {
        return <div {...readerFocus} className="admin-page report-page admin-reader-page margin-report-page">
            {posted.switcher}
            {estimateNotice}
            {reportNotice}
        </div>;
    }

    if (isLoading && !data) {
        return <div {...readerFocus} className="admin-page report-page admin-reader-page margin-report-page">
            {posted.switcher}
            {estimateNotice}
            <div style={{ padding: '80px', textAlign: 'center', color: 'var(--text-muted)' }}>Loading margin data...</div>
        </div>;
    }

    const targetMargin = 28.6;
    const currentMargin = data?.summary.totalMarginPct || 0;
    const isTargetMet = currentMargin >= targetMargin;

    return (
        <div {...readerFocus} className="admin-page report-page admin-reader-page margin-report-page">
            {posted.switcher}
            <header className="page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                    <h1 className="page-title">Gross Margin Analysis（目前成本估算）</h1>
                    <p className="page-subtitle">SKU 毛利與六個月趨勢均按目前成本估算</p>
                </div>
                <div className="flex gap-12 reader-toolbar" style={{ alignItems: 'center' }}>
                    <input
                        type="month"
                        value={period}
                        onChange={e => setPeriod(e.target.value)}
                        className="input-field"
                        style={{ width: '180px' }}
                    />
                    <button className="btn btn-primary" onClick={() => queryClient.invalidateQueries()}>Refresh</button>
                </div>
            </header>

            {estimateNotice}
            {reportNotice}

            {/* Top Summary Cards */}
            <div className="reader-summary-grid">
                <div className="stat-card">
                    <div className="stat-label">Total Revenue（明細收入）</div>
                    <div className="stat-value price" style={{ marginTop: '12px' }}>
                        ${data?.summary.totalRevenue.toLocaleString() ?? 0}
                    </div>
                </div>
                <div className="stat-card">
                    <div className="stat-label">Total COGS（目前成本估算）</div>
                    <div className="stat-value price" style={{ marginTop: '12px', color: '#f87171' }}>
                        ${data?.summary.totalCogs.toLocaleString() ?? 0}
                    </div>
                </div>
                <div className="stat-card">
                    <div className="stat-label">Gross Margin ($)（估算）</div>
                    <div className="stat-value price" style={{ marginTop: '12px', color: '#10b981' }}>
                        ${data?.summary.totalMargin.toLocaleString() ?? 0}
                    </div>
                </div>
                <div className="stat-card" style={{ border: isTargetMet ? '1px solid #10b981' : '1px solid #f59e0b' }}>
                    <div className="stat-label">Gross Margin (%)（估算）</div>
                    <div className="stat-value tabular price-lg" style={{ marginTop: '12px', color: isTargetMet ? '#10b981' : '#f59e0b' }}>
                        {currentMargin}%
                    </div>
                    <div style={{ fontSize: '12px', marginTop: '8px', color: 'var(--text-muted)' }}>
                        Target（估算比較）: {targetMargin}% ({isTargetMet ? 'PASSED' : 'MISSED'})
                    </div>
                </div>
            </div>

            <div className="report-grid-balanced">
                {/* Trend Chart */}
                <section className="card" style={{ padding: '24px' }}>
                    <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '20px' }}>6-Month Margin Trend（目前成本估算）</h3>
                    <ReportReadNotice label="趨勢" isError={trendHasError} error={trendError}
                        hasData={trend != null} isFetching={trendIsFetching} onRetry={() => { void refetchTrend({ cancelRefetch: false }); }} />
                    {trendIsLoading && !trendHasError && <p role="status">趨勢載入中…</p>}
                    {!trendHasError && trend?.length === 0 && <p>此期間沒有趨勢資料。</p>}
                    {trend && !isReportAccessDenied(trendError) && <div style={{ width: '100%', height: '300px' }}>
                        <ResponsiveContainer>
                            <LineChart data={trend || []}>
                                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.1)" />
                                <XAxis dataKey="period" stroke="var(--text-muted)" />
                                <YAxis yAxisId="left" stroke="var(--text-muted)" />
                                <YAxis yAxisId="right" orientation="right" stroke="#10b981" domain={[0, 100]} />
                                <Tooltip contentStyle={{ background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '8px' }} />
                                <Line yAxisId="left" type="monotone" dataKey="revenue" stroke="#8b5cf6" name="Revenue ($)（明細收入）" strokeWidth={2} />
                                <Line yAxisId="right" type="monotone" dataKey="marginPct" stroke="#10b981" name="Margin (%)（估算）" strokeWidth={2} />
                            </LineChart>
                        </ResponsiveContainer>
                    </div>}
                </section>

                {/* SKU Breakdown Table */}
                <section className="card" style={{ padding: '24px', overflowY: 'auto', maxHeight: '500px' }}>
                    <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '20px' }}>SKU Margin Breakdown（目前成本估算）</h3>
                    <div className="table-container reader-table-scroll" role="region" aria-label="毛利明細表" tabIndex={0}>
                        <table className="table">
                            <thead>
                                <tr>
                                    <th>Product</th>
                                    <th style={{ textAlign: 'right' }}>Qty</th>
                                    <th style={{ textAlign: 'right' }}>Revenue</th>
                                    <th style={{ textAlign: 'right' }}>Margin %（估算）</th>
                                    <th style={{ textAlign: 'right' }}>Contrib. %（估算）</th>
                                </tr>
                            </thead>
                            <tbody>
                                {data?.products.map(p => (
                                    <tr key={p.id}>
                                        <td>
                                            <div style={{ fontWeight: 600 }}>{p.name}</div>
                                            <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{p.sku}</div>
                                        </td>
                                        <td style={{ textAlign: 'right' }} className="tabular">{p.qty}</td>
                                        <td style={{ textAlign: 'right' }} className="price">${p.revenue.toLocaleString()}</td>
                                        <td style={{ textAlign: 'right', color: p.marginPct >= targetMargin ? '#10b981' : '#f87171' }} className="tabular">
                                            {p.marginPct}%
                                        </td>
                                        <td style={{ textAlign: 'right' }} className="tabular">{p.contributionPct}%</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </section>
            </div>
        </div>
    );
}
