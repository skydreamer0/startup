import { lazy, Suspense } from 'react';
import { createBrowserRouter, createRoutesFromElements, RouterProvider, Route, Navigate, Outlet } from 'react-router-dom';
import StockReconciliationPage from './pages/Inventory/StockReconciliationPage';
import { AuthProvider } from './hooks/useAuth';
import { useAuth } from './hooks/authContext';
import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
import UsersPage from './pages/UsersPage';
import StorePolicyPage from './pages/StorePolicyPage';
import RolesPage from './pages/RolesPage';
import AuditLogsPage from './pages/AuditLogsPage';
import CustomerListPage from './pages/CRM/CustomerListPage';
import CrmAnalyticsPage from './pages/CRM/CrmAnalyticsPage';
import CustomerDetailPage from './pages/CRM/CustomerDetailPage';
import InventoryEntry from './pages/Inventory/InventoryEntry';
import InventoryAnalyticsPage from './pages/Inventory/InventoryAnalyticsPage';
import SupplierListPage from './pages/Inventory/SupplierListPage';
import OrderListPage from './pages/Orders/OrderListPage';
import MarginAnalysisPage from './pages/Reports/MarginAnalysisPage';
import CashFlowPage from './pages/Reports/CashFlowPage';
import SalesRankingPage from './pages/Reports/SalesRankingPage';
import AdminLayout from './layouts/AdminLayout';
import PlanGate from './components/PlanGate';
import BatchListPage from './pages/Inventory/BatchListPage';
import ShiftListPage from './pages/Shifts/ShiftListPage';
import AccountingSyncPage from './pages/AccountingSyncPage';
import StockOperationsPage from './pages/Receiving/StockOperationsPage';
import DraftStockOperationsPage from './pages/Receiving/DraftStockOperationsPage';
import ReceivingDraftPage from './pages/Receiving/ReceivingDraftPage';
import MarketingPage from './pages/Marketing/MarketingPage';

// Native and Nginx serve the real POS app under /pos. Keep the old mock-ups
// available only in Admin's development server, not its production bundle.
const DevPosPreview = import.meta.env.DEV ? lazy(() => import('./pages/POS/PosPreviewPage')) : null;
const DevPosPrototype = import.meta.env.DEV ? lazy(() => import('./pages/POS/PosCheckoutPrototype')) : null;

function ProtectedRoute() {
    const { user, loading } = useAuth();
    if (loading) return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', color: 'var(--text-muted)' }}>Loading...</div>;
    return user ? <Outlet /> : <Navigate to="/login" replace />;
}

function PublicRoute() {
    const { user, loading } = useAuth();
    if (loading) return null;
    return user ? <Navigate to="/dashboard" replace /> : <Outlet />;
}

const router = createBrowserRouter(createRoutesFromElements(
    <Route element={<AuthProvider><Outlet /></AuthProvider>}>
                    {/* Public */}
                    <Route element={<PublicRoute />}>
                        <Route path="/login" element={<LoginPage />} />
                    </Route>

                    {/* Protected */}
                    <Route element={<ProtectedRoute />}>
                        {DevPosPreview && DevPosPrototype && (
                            <Route element={<Suspense fallback={null}><Outlet /></Suspense>}>
                                <Route path="/pos" element={<DevPosPreview />} />
                                <Route path="/pos/prototype" element={<DevPosPrototype />} />
                            </Route>
                        )}
                        <Route element={<AdminLayout />}>
                            <Route path="/dashboard" element={<DashboardPage />} />
                            <Route path="/users" element={<UsersPage />} />
                            <Route path="/store-policy" element={<StorePolicyPage />} />
                            <Route path="/roles" element={<RolesPage />} />
                            <Route path="/audit-logs" element={<AuditLogsPage />} />
                            {/* CRM Phase 3 */}
                            <Route path="/crm" element={<CustomerListPage />} />
                            <Route path="/crm/analytics" element={<PlanGate plan="pro"><CrmAnalyticsPage /></PlanGate>} />
                            <Route path="/crm/:id" element={<CustomerDetailPage />} />
                            {/* Inventory Phase 3 */}
                            <Route path="/inventory/reconciliation" element={<StockReconciliationPage />} />
                            <Route path="/inventory" element={<InventoryEntry />} />
                            <Route path="/inventory/operations" element={<StockOperationsPage />} />
                            <Route path="/inventory/operations/receiving/:draftId/:lineId/:revision" element={<DraftStockOperationsPage />} />
                            <Route path="/receiving" element={<ReceivingDraftPage />} />
                            <Route path="/inventory/analytics" element={<PlanGate plan="pro"><InventoryAnalyticsPage /></PlanGate>} />
                            <Route path="/suppliers" element={<SupplierListPage />} />
                            {/* Inventory batches Phase 8 */}
                            <Route path="/inventory/batches" element={<BatchListPage />} />
                            {/* Orders Phase 4 */}
                            <Route path="/orders" element={<OrderListPage />} />
                            {/* Shifts Phase 8 */}
                            <Route path="/shifts" element={<ShiftListPage />} />
                            {/* Marketing Phase 6 — pro */}
                            <Route path="/marketing/line" element={<MarketingPage />} />
                            {/* Financial Reports Phase 5 — starter+ */}
                            <Route path="/reports/margin" element={<PlanGate plan="starter"><MarginAnalysisPage /></PlanGate>} />
                            <Route path="/reports/cashflow" element={<PlanGate plan="starter"><CashFlowPage /></PlanGate>} />
                            <Route path="/reports/sales-ranking" element={<PlanGate plan="starter"><SalesRankingPage /></PlanGate>} />
                            {/* Integrations Phase 6 — pro */}
                            <Route path="/integrations/accounting" element={<AccountingSyncPage />} />
                        </Route>
                    </Route>

                    {/* Default redirect */}
                    <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Route>
));

export default function App() {
    return <RouterProvider router={router} />;
}
