import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/authContext';
import { usePlan, planMeets, type PlanName } from '../hooks/usePlan';
import { useTheme } from '../contexts/theme-context';
import { WorkstationIcon, type WorkstationIconName } from '../components/WorkstationIcon';
import { PlanUpgradeToast } from '../components/PlanUpgradeToast';
import brandMarkDark from '../assets/brand/flow-capsule-v1/mark-dark.svg?no-inline';
import './Workstation.css';

type Destination = { to: string; search?: string; label: string; icon: WorkstationIconName; plan?: PlanName; permission?: string; end?: boolean; aria?: string };
const groups: { label: string; items: Destination[] }[] = [
    { label: '門市營運', items: [
        { to: '/dashboard', label: '營運工作台', icon: 'home' },
        { to: '/inventory', search: '?view=workbench', permission: 'read:products', label: '商品庫存', icon: 'stock', end: true },
        { to: '/receiving', permission: 'read:products', label: '收貨草稿', icon: 'draft', aria: '人工收貨草稿' },
        { to: '/inventory/operations', permission: 'read:products', label: '庫存過帳', icon: 'check' },
        { to: '/inventory/reconciliation', permission: 'read:products', label: '庫存差異對帳', icon: 'list' },
        { to: '/inventory/batches', permission: 'read:products', label: '批號管理', icon: 'batch' },
    ] },
    { label: '管理作業', items: [
        { to: '/crm', permission: 'read:crm', label: '客戶', icon: 'users', end: true },
        { to: '/suppliers', permission: 'read:suppliers', label: '供應商', icon: 'shop' },
        { to: '/orders', permission: 'read:orders', label: '訂單', icon: 'file' },
        { to: '/shifts', permission: 'read:shifts', label: '交班與日結', icon: 'time' },
    ] },
    { label: '分析與財務', items: [
        { to: '/crm/analytics', permission: 'read:analytics', label: '客戶分析', icon: 'chart', plan: 'pro' },
        { to: '/inventory/analytics', permission: 'read:analytics', label: '庫存分析', icon: 'chart', plan: 'pro' },
        { to: '/reports/margin', permission: 'read:reports', label: '毛利分析', icon: 'chart', plan: 'starter' },
        { to: '/reports/cashflow', permission: 'read:reports', label: '現金流量', icon: 'file', plan: 'starter' },
        { to: '/reports/sales-ranking', permission: 'read:reports', label: '銷售排行', icon: 'list', plan: 'starter' },
    ] },
    { label: '行銷與整合', items: [
        { to: '/marketing/line', permission: 'manage:marketing', label: 'LINE 推播', icon: 'message', plan: 'pro' },
        { to: '/integrations/accounting', permission: 'read:accounting', label: '會計同步', icon: 'file', plan: 'pro' },
    ] },
    { label: '系統管理', items: [
        { to: '/users', permission: 'read:users', label: '使用者', icon: 'users' },
        { to: '/store-policy', label: '門市營運政策', icon: 'shop' },
        { to: '/roles', permission: 'read:roles', label: '角色權限', icon: 'lock' },
        { to: '/audit-logs', permission: 'read:audit_logs', label: '稽核紀錄', icon: 'list' },
    ] },
];

export default function AdminLayout() {
    const { user, logout, hasPermission } = useAuth();
    const { theme, toggleTheme } = useTheme();
    const { data: planInfo } = usePlan();
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const drawer = useRef<HTMLDialogElement>(null);
    const [open, setOpen] = useState(false);
    const destinations = groups.flatMap(group => group.items);
    const current = destinations.find(item => item.to === pathname)
        ?? destinations.find(item => !item.end && pathname.startsWith(item.to + '/'));
    const pageName = current?.label ?? (pathname.startsWith('/crm/') ? '客戶資料' : '藥局工作站');
    const themeLabel = theme === 'dark' ? '切換為淺色模式' : '切換為深色模式';

    useEffect(() => {
        if (!open) return;
        const desktop = window.matchMedia('(min-width: 801px)');
        const closeOnDesktop = () => { if (desktop.matches) drawer.current?.close(); };
        closeOnDesktop();
        desktop.addEventListener('change', closeOnDesktop);
        return () => desktop.removeEventListener('change', closeOnDesktop);
    }, [open]);

    const navigation = <>
        <div className="ws-brand">
            <img src={brandMarkDark} alt="" width={39} height={39} />
            <div><strong>藥局工作站</strong><small lang="en">PHARMACY ADMIN</small></div>
        </div>
        <nav className="ws-nav" aria-label="後台導覽">
            {groups.map(group => {
                const items = group.items.filter(item =>
                    (!item.plan || planMeets(planInfo?.plan, item.plan)) && (!item.permission || hasPermission(item.permission)));
                if (!items.length) return null;
                return <div key={group.label}>
                    <div className="ws-caption">{group.label}</div>
                    {items.map(item => (
                        <NavLink key={item.to} to={{ pathname: item.to, search: item.search }} end={item.end} aria-label={item.aria}
                            onClick={() => drawer.current?.close()}>
                            <WorkstationIcon name={item.icon} /><span>{item.label}</span>
                        </NavLink>
                    ))}
                </div>;
            })}
        </nav>
        <footer className="ws-person">
            <div className="ws-user"><WorkstationIcon name="users" />
                <div><strong>{user?.fullName}</strong><small>{user?.roles?.join(' · ')}</small></div>
            </div>
            <div className="ws-account-actions">
                <button type="button" onClick={toggleTheme} title={themeLabel} aria-label={themeLabel}>
                    <WorkstationIcon name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
                </button>
                <button type="button" onClick={() => { drawer.current?.close(); logout(); navigate('/login'); }}>
                    <WorkstationIcon name="logout" size={17} />登出
                </button>
            </div>
        </footer>
    </>;

    return (
        <div className="admin-layout workstation">
            <aside className="sidebar ws-rail">{navigation}</aside>
            <div className="ws-workspace">
                <header className="ws-top">
                    <button type="button" className="ws-menu" aria-label="開啟後台導覽" aria-expanded={open}
                        aria-controls="ws-drawer" onClick={() => { drawer.current?.showModal(); setOpen(true); }}>
                        <WorkstationIcon name="menu" />
                    </button>
                    <span className="ws-crumb-root"><WorkstationIcon name="shop" size={17} />門市後台
                        <WorkstationIcon name="right" size={13} /></span>
                    <strong>{pageName}</strong>
                </header>
                <main className="main-content ws-main"><Outlet /></main>
            </div>
            <dialog id="ws-drawer" className="ws-drawer" ref={drawer} aria-label="後台導覽"
                onClose={() => setOpen(false)} onClick={event => {
                    if (event.target === drawer.current) {
                        const rect = drawer.current.getBoundingClientRect();
                        if (event.clientX >= rect.right || event.clientY >= rect.bottom) drawer.current.close();
                    }
                }}>
                {open && <><button type="button" className="ws-close" aria-label="關閉後台導覽" onClick={() => drawer.current?.close()}>
                    <WorkstationIcon name="close" /></button>{navigation}</>}
            </dialog>
            <PlanUpgradeToast />
        </div>
    );
}
