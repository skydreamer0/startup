import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { identityApi, type PolicyHistory } from '../api/identity';
import { currentAuthGeneration, subscribeAuthGeneration } from '../api/authSession';
import { isReportAccessDenied } from '../components/ReportReadNotice';
import { useAuth } from '../hooks/authContext';
import { useGuardedRead } from '../hooks/useGuardedRead';
import {
    checkPolicyPointer, policyPointer, readPolicyPointer, replacePolicyPointer,
    type PolicyChange, type PolicyCheck, type PolicyPointer,
} from '../lib/policyPointer';

type Rules = PolicyHistory['defaults'];
type Kind = PolicyChange['kind'];
const names = { PROPOSE: '提案', ACTIVATE: '核准啟用', REVOKE: '停用' };

export default function StorePolicyPage() {
    const { user, loading } = useAuth();
    const generation = useSyncExternalStore(subscribeAuthGeneration, currentAuthGeneration);
    if (loading || !user?.id) return <main><h1>門市營運政策</h1><p>請先確認登入狀態。</p></main>;
    return <PolicySession key={JSON.stringify([generation, user.id])} actor={user.id} generation={generation} />;
}

function initial(actor: string) {
    try { return readPolicyPointer(actor); }
    catch { return undefined; }
}

function PolicySession({ actor, generation }: { actor: string; generation: number }) {
    const q = useGuardedRead<PolicyHistory>({
        queryKey: ['single-store-policy', generation], retry: false, gcTime: 0,
        queryFn: ({ signal }) => identityApi.policyHistory(signal),
    });
    const [pending, setPending] = useState(() => initial(actor));
    const [check, setCheck] = useState<PolicyCheck | null>(null);
    const [denied, setDenied] = useState(false);
    const [notice, setNotice] = useState('');
    const [busy, setBusy] = useState(false);
    const working = useRef(false);
    const mounted = useRef(false);
    useLayoutEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    const current = () => mounted.current && generation === currentAuthGeneration();
    const supported = !!globalThis.crypto?.subtle && typeof globalThis.crypto?.randomUUID === 'function';
    const locked = busy || q.isFetching;
    const writeBlocked = locked || pending === undefined || !supported;

    function keep(previous: PolicyPointer | null, next: PolicyPointer | null) {
        try { replacePolicyPointer(actor, previous, next); }
        catch {
            setPending(undefined);
            throw new Error('請核對異動紀錄');
        }
        setPending(next);
        setCheck(null);
    }

    async function refresh(original: PolicyPointer | null | undefined) {
        setCheck(null);
        const latest = await q.refetch();
        if (!current() || !latest.isSuccess || !latest.data) return;
        setDenied(false);
        if (!original) return;
        const status = await checkPolicyPointer(actor, latest.data, original);
        if (!current()) return;
        if (status === 'matched') {
            keep(original, null);
            setNotice('已核對原操作與異動紀錄 #' + (original.revision + 1) + '。');
        } else {
            setNotice('');
            setCheck(status);
        }
    }

    // Serialize at the click boundary, including the time spent hashing and
    // saving the pointer before the first request. A GET never submits a POST.
    async function run(action: () => Promise<void>) {
        if (!current() || working.current || q.isFetching) return;
        working.current = true;
        setBusy(true);
        try {
            await action();
        } catch (error) {
            if (!current()) return;
            setCheck(null);
            if (isReportAccessDenied(error)) setDenied(true);
            setNotice('未確認變更。請先查回異動紀錄，勿重複送出。');
        } finally {
            working.current = false;
            if (current()) setBusy(false);
        }
    }
    const reload = () => run(() => refresh(pending));

    if (denied || !q.data || q.isError) return (
        <main>
            <h1>門市營運政策</h1>
            <p role="status">{q.isFetching ? '讀取中…' : '無法讀取。請用獲委任的主管或負責人帳號及密碼登入。'}</p>
            <button type="button" disabled={locked} onClick={reload}>重新讀取</button>
        </main>
    );
    const data = q.data;
    const revision = data.events.length;
    const draft = data.events[0]?.kind === 'PROPOSE' ? data.events[0] : null;
    const retry = !!pending && !pending.acknowledged && pending.revision === revision && check === 'absent';
    function submit(kind: Kind, reason: string, rules: Rules) {
        if (writeBlocked || (pending && (!retry || pending.kind !== kind))) return;
        const target = kind === 'ACTIVATE' ? draft?.id : data.active?.id;
        if (!reason.trim() || (kind !== 'PROPOSE' && (data.office !== 'OWNER' || !target))) return;
        void run(async () => {
            setNotice('');
            const common = { id: pending?.id ?? crypto.randomUUID(), reason: reason.trim(), expectedRevision: revision };
            const body: PolicyChange = kind === 'PROPOSE' ? { ...common, kind, rules }
                : { ...common, kind, proposalId: target! };
            const pointer = await policyPointer(actor, data, body);
            if (!current()) return;
            if (pending && pointer.fingerprint !== pending.fingerprint) {
                setNotice('內容與原操作不同。請核對原版次、規則和原因，無法用同一識別碼改送其他內容。');
                return;
            }
            keep(pending ?? null, pointer);
            await identityApi.changePolicy(body);
            if (!current()) return;
            const received = { ...pointer, acknowledged: true };
            keep(pointer, received);
            await refresh(received);
        });
    }

    return (
        <main>
            <h1>門市營運政策</h1>
            <p>{data.active ? '已啟用：' + data.active.id : '尚未啟用。預設值不會自動授權營運。'}</p>
            {(!supported || pending === undefined) &&
                <p role="alert">無法保留或核對本分頁的操作識別碼，僅供查閱。請先核對最新紀錄。</p>}
            {pending && <section aria-label="原政策操作">
                <p>待核對 {names[pending.kind]} · 原版次 #{pending.revision} · <code>{pending.id}</code></p>
                {retry && <p>尚未查到原紀錄。只有相同規則、原因與原版次才能用原識別碼重送。</p>}
                {check === 'inconsistent' && <p role="alert">回條與異動紀錄不一致，請由負責人核對。暫停送出。</p>}
                {check === 'superseded' && <>
                    <p>其他異動已先取得下一版次。原操作未列入紀錄，請核對後再編輯。</p>
                    <button type="button" disabled={locked} onClick={() => run(async () => {
                        keep(pending, null);
                        setNotice('已結束原操作，未送出變更。');
                    })}>已核對新版，結束原操作</button>
                </>}
            </section>}
            <p role="status">{notice}</p>
            <button type="button" disabled={locked} onClick={reload}>
                {pending ? '查回原操作' : '重新讀取紀錄'}
            </button>
            <Editor key={revision} data={data} blocked={writeBlocked || (!!pending && !retry)}
                retryKind={retry && pending ? pending.kind : null} submit={submit} />
            <h2>版本與異動紀錄</h2>
            <ol>{data.events.map(event => <li key={event.id}>
                #{event.revision} {names[event.kind]} · {new Date(event.recorded_at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}
                {' · '}{event.reason} · 操作者 {event.actor_id}
            </li>)}</ol>
        </main>
    );
}

function Editor({ data, blocked, retryKind, submit }: {
    data: PolicyHistory;
    blocked: boolean;
    retryKind: Kind | null;
    submit: (kind: Kind, reason: string, rules: Rules) => void;
}) {
    const draft = data.events[0]?.kind === 'PROPOSE' ? data.events[0] : null;
    const source = draft?.rules ?? data.active?.rules ?? data.defaults;
    const [days, setDays] = useState(String(source.refund.windowDays));
    const [partial, setPartial] = useState(source.refund.partial);
    const [after, setAfter] = useState(source.refund.afterWindow);
    const [reason, setReason] = useState('');
    const proposed = { ...source, refund: { ...source.refund, windowDays: Number(days), afterWindow: after, partial } };
    function action(kind: Kind, label: string) {
        const invalid = kind === 'PROPOSE' && (!Number.isInteger(Number(days)) || Number(days) < 1 || Number(days) > 365);
        return <button type="button"
            disabled={blocked || !reason.trim() || invalid || (!!retryKind && retryKind !== kind)}
            onClick={() => submit(kind, reason, proposed)}>
            {retryKind === kind ? '重送原操作（' + names[kind] + '）' : label}
        </button>;
    }
    return (
        <fieldset disabled={blocked} style={{ border: 0, padding: 0, margin: 0 }}>
            <section>
                <h2>退款規則提案</h2>
                <label>購買日起可退天數（含購買日） <input type="number" min="1" max="365"
                    value={days} onChange={e => setDays(e.target.value)} /></label>
                <label>逾期退款 <select value={after}
                    onChange={e => setAfter(e.target.value as Rules['refund']['afterWindow'])}>
                    <option value="OWNER_WITH_REASON">負責人說明原因後例外核准</option>
                    <option value="DENY">不接受</option>
                </select></label>
                <label><input type="checkbox" checked={partial}
                    onChange={e => setPartial(e.target.checked)} />允許部分退款</label>
                <p>主管操作，限原單、原付款及剩餘金額。混合付款不提供退款，退款不增加庫存。</p>
                <h2>本版安全規則</h2>
                <p>台灣時間午夜切日，不跨午夜開班。日結須由主管確認及對帳。退回品只入隔離庫，不可恢復可售。</p>
                <label>本次異動原因 <input maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></label>
                <p>{action('PROPOSE', '儲存為新提案')}</p>
            </section>
            {data.office === 'OWNER' && <section>
                <h2>負責人核准</h2>
                {draft && <>
                    <p>待核准版本 #{draft.revision}：{draft.rules.refund.windowDays} 天、
                        {draft.rules.refund.partial ? '可部分退款' : '限全額退款'}，
                        {draft.rules.refund.afterWindow === 'DENY' ? '逾期不接受' : '逾期需負責人說明'}。
                        核准只會啟用上列已儲存提案。表單中的其他修改須另存新提案。</p>
                    {action('ACTIVATE', '核准並啟用 #' + draft.revision)}
                </>}
                {data.active && action('REVOKE', '停用目前版本')}
            </section>}
        </fieldset>
    );
}
