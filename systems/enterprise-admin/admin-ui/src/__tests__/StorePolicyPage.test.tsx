import '@testing-library/jest-dom/vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import { webcrypto } from 'node:crypto';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {AuthContext,type AuthContextType} from '../hooks/authContext';
import StorePolicyPage from '../pages/StorePolicyPage';
const {get,post}=vi.hoisted(()=>({get:vi.fn(),post:vi.fn()}));
vi.mock('../api/client',()=>({default:{get,post}}));
beforeEach(() => { vi.stubGlobal('crypto', webcrypto); sessionStorage.clear(); });
afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks(); });
const proposal='00000000-0000-4000-8000-000000000001';
const rules={schema:1,refund:{windowDays:7,partial:true,afterWindow:'OWNER_WITH_REASON',authority:'SUPERVISOR',
 tender:'SINGLE_ORIGINAL',physicalReturn:'SEPARATE'},closing:{timeZone:'Asia/Taipei',cutoff:'00:00',overnight:false,
 requireReconciliation:true,authority:'SUPERVISOR',correction:'OWNER_APPEND_ONLY'},returns:{destination:'QUARANTINE',release:false}};
const mount=(office:string, actor='a')=>{
 get.mockResolvedValue({status:200,data:{success:true,data:{office,defaults:rules,active:null,events:[{id:proposal,kind:'PROPOSE',revision:1,
  rules,reason:'初次',actor_id:'a',tenant_id:'t',store_id:'t',proposal_id:null,recorded_at:'2026-12-01T00:00:00Z'}]}}});
 post.mockImplementation(async (_path:string,body:{id:string})=>({status:200,data:{success:true,data:{id:body.id,revision:2}}}));
 return render(<QueryClientProvider client={new QueryClient()}><AuthContext.Provider value={{user:{id:actor},loading:false} as AuthContextType}><StorePolicyPage/></AuthContext.Provider></QueryClientProvider>);
};
it('can propose a scoped change but never offers supervisor activation',async()=>{
 mount('SUPERVISOR');fireEvent.change(await screen.findByLabelText(/購買日起/),{target:{value:'5'}});
 fireEvent.change(screen.getByLabelText(/異動原因/),{target:{value:'計畫試行'}});
 fireEvent.click(screen.getByText('儲存為新提案'));
 await waitFor(()=>expect(post).toHaveBeenCalledWith('/organization/operating-policy',expect.objectContaining({kind:'PROPOSE',expectedRevision:1,rules:expect.objectContaining({refund:expect.objectContaining({windowDays:5})})}), { _retry:true, timeout:15000 }));
 expect(screen.queryByRole('button',{name:/核准並啟用/})).not.toBeInTheDocument();
});
it('owner activation identifies the saved proposal, not unsaved form changes',async()=>{
 mount('OWNER');const button=await screen.findByRole('button',{name:/核准並啟用/});expect(button).toBeDisabled();
 fireEvent.change(screen.getByLabelText(/購買日起/),{target:{value:'2'}});fireEvent.change(screen.getByLabelText(/異動原因/),{target:{value:'核准原案'}});
 fireEvent.click(button);await waitFor(()=>expect(post).toHaveBeenCalledTimes(1));
 const body=post.mock.calls[0][1];expect(body).toMatchObject({kind:'ACTIVATE',proposalId:proposal,reason:'核准原案'});
 expect(body).not.toHaveProperty('rules');
});
it('does not clear the form or report success for a different command receipt',async()=>{
 mount('OWNER');
 const button=await screen.findByRole('button',{name:/核准並啟用/});
 post.mockResolvedValueOnce({status:200,data:{success:true,data:{id:proposal,revision:2}}});
 fireEvent.change(screen.getByLabelText(/異動原因/),{target:{value:'請核對這次回執'}});
 fireEvent.click(button);
 expect(await screen.findByText(/未確認變更/)).toBeVisible();
 expect(screen.getByLabelText(/異動原因/)).toHaveValue('請核對這次回執');
 expect(get).toHaveBeenCalledTimes(1);
 expect(post).toHaveBeenCalledTimes(1);
});

const reasonInput = () => screen.getByLabelText(/異動原因/);
const typeReason = (text: string) => fireEvent.change(reasonInput(), { target: { value: text } });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const first = { id: proposal, kind: 'PROPOSE', revision: 1, rules, reason: '初次',
    actor_id: 'a', tenant_id: 't', store_id: 't', proposal_id: null, recorded_at: '2026-12-01T00:00:00Z' };
function history(next: Record<string, unknown>) {
    return { status: 200, data: { success: true, data: {
        office: 'OWNER', defaults: rules, active: next.kind === 'ACTIVATE' ? { id: proposal, rules } : null,
        events: [{ ...first, revision: 2, ...next }, first],
    } } };
}
async function lose() {
    const view = mount('OWNER');
    const submit = await screen.findByRole('button', { name: /核准並啟用/ });
    post.mockRejectedValueOnce(new Error('lost reply'));
    typeReason('只留在人工表單的說明');
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(await screen.findByText(/未確認變更/)).toBeVisible();
    expect(button(/核准並啟用/)).toBeDisabled();
    expect(button('儲存為新提案')).toBeDisabled();
    expect(post).toHaveBeenCalledTimes(1);
    const body = post.mock.calls[0][1];
    expect(sessionStorage.length).toBe(1);
    const record = sessionStorage.getItem(sessionStorage.key(0)!)!;
    expect(record).toContain(body.id);
    expect(record).not.toMatch(/只留在人工表單|reason|rules|token|windowDays|初次/i);
    return { view, body };
}
const activation = (body: { id: string; reason: string }) => ({
    id: body.id, reason: body.reason, kind: 'ACTIVATE', rules: null, proposal_id: proposal,
});

it('recovers an accepted action from the immutable history without repeating a POST', async () => {
    const { body } = await lose();
    get.mockResolvedValueOnce(history(activation(body)));
    fireEvent.click(button('查回原操作'));
    expect(await screen.findByText(/已核對原操作與異動紀錄 #2/)).toBeVisible();
    expect(sessionStorage.length).toBe(0);
    expect(reasonInput()).toHaveValue('');
    expect(button('停用目前版本')).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
});

it('requires a fresh read and the same ID, proposal, revision and reason after a reload', async () => {
    const { view, body } = await lose();
    view.unmount();
    const other = mount('OWNER', 'b');
    await screen.findByRole('button', { name: /核准並啟用/ });
    expect(screen.queryByText(body.id)).toBeNull();
    expect(screen.queryByText('查回原操作')).toBeNull();
    other.unmount();
    mount('OWNER');
    const lookup = await screen.findByRole('button', { name: '查回原操作' });
    expect(reasonInput()).toHaveValue('');
    expect(screen.getByText(body.id)).toBeVisible();
    expect(screen.queryByText(/重送原操作/)).toBeNull();
    fireEvent.click(lookup);
    const retry = await screen.findByRole('button', { name: /重送原操作/ });
    typeReason('不同內容');
    fireEvent.click(retry);
    expect(await screen.findByText(/內容與原操作不同/)).toBeVisible();
    expect(post).toHaveBeenCalledTimes(1);
    typeReason(body.reason);
    get.mockResolvedValueOnce(history(activation(body)));
    fireEvent.click(retry);
    expect(await screen.findByText(/已核對原操作與異動紀錄 #2/)).toBeVisible();
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1]).toEqual(body);
});

it('does not replay an acknowledged action missing in the latest history', async () => {
    mount('OWNER');
    const submit = await screen.findByRole('button', { name: /核准並啟用/ });
    typeReason('原操作');
    fireEvent.click(submit);
    expect(await screen.findByText(/回條與異動紀錄不一致/)).toBeVisible();
    expect(submit).toBeDisabled();
    expect(screen.queryByText(/重送原操作/)).toBeNull();
    fireEvent.click(button('查回原操作'));
    expect(await screen.findByText(/回條與異動紀錄不一致/)).toBeVisible();
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(sessionStorage.key(0)!)!).acknowledged).toBe(true);
});

it.each([{ actor_id: 'other' }, { reason: '不同的操作' }])('does not accept a matching ID with wrong details, case %#', async patch => {
    const { body } = await lose();
    get.mockResolvedValueOnce(history({ ...activation(body), ...patch }));
    fireEvent.click(button('查回原操作'));
    expect(await screen.findByText(/回條與異動紀錄不一致/)).toBeVisible();
    expect(button('停用目前版本')).toBeDisabled();
    expect(screen.queryByText(/重送原操作/)).toBeNull();
    expect(sessionStorage.length).toBe(1);
});

it('requires review of an intervening action and never reuses the original on a newer base', async () => {
    await lose();
    get.mockResolvedValueOnce(history({ id: '00000000-0000-4000-8000-000000000002', actor_id: 'other' }));
    fireEvent.click(button('查回原操作'));
    const acknowledge = await screen.findByRole('button', { name: '已核對新版，結束原操作' });
    expect(screen.queryByText(/重送原操作/)).toBeNull();
    expect(button('儲存為新提案')).toBeDisabled();
    fireEvent.click(acknowledge);
    expect(await screen.findByText(/已結束原操作/)).toBeVisible();
    expect(sessionStorage.length).toBe(0);
    expect(post).toHaveBeenCalledTimes(1);
});

it('hides the prior rules on denied writes through a failed refresh and preserves the command', async () => {
    mount('OWNER');
    const submit = await screen.findByRole('button', { name: /核准並啟用/ });
    post.mockRejectedValueOnce({ response: { status: 403 } });
    typeReason('只留表單');
    fireEvent.click(submit);
    expect(await screen.findByText(/無法讀取/)).toBeVisible();
    expect(screen.queryByLabelText(/購買日起/)).toBeNull();
    expect(screen.queryByText(/初次/)).toBeNull();
    get.mockRejectedValueOnce({ response: { status: 503 } });
    fireEvent.click(button('重新讀取'));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/無法讀取/)).toBeVisible();
    expect(screen.queryByLabelText(/異動原因/)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
    expect(sessionStorage.length).toBe(1);
});

it('cannot send if the command reference cannot be retained', async () => {
    mount('SUPERVISOR');
    const submit = await screen.findByRole('button', { name: '儲存為新提案' });
    typeReason('合成操作');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    fireEvent.click(submit);
    expect(await screen.findByText(/僅供查閱/)).toBeVisible();
    expect(submit).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
});

it('pairs an exact stored proposal with its own rules, including a reordered JSON object', async () => {
    mount('SUPERVISOR');
    const submit = await screen.findByRole('button', { name: '儲存為新提案' });
    typeReason('新提案');
    fireEvent.change(screen.getByLabelText(/購買日起/), { target: { value: '3' } });
    post.mockImplementationOnce(async (_: string, body: { id: string; reason: string; rules: typeof rules }) => {
        const { returns, closing, refund, schema } = body.rules;
        get.mockResolvedValueOnce(history({ id: body.id, reason: body.reason, rules: { returns, closing, refund, schema } }));
        return { status: 200, data: { success: true, data: { id: body.id, revision: 2 } } };
    });
    fireEvent.click(submit);
    expect(await screen.findByText(/已核對原操作與異動紀錄 #2/)).toBeVisible();
    expect(sessionStorage.length).toBe(0);
    expect(post.mock.calls[0][1].rules.refund.windowDays).toBe(3);
});

it('holds a revoked version until the journal identifies that exact active proposal', async () => {
    const active = activation({ id: '00000000-0000-4000-8000-000000000002', reason: '已核准' });
    const initial = history(active);
    get.mockResolvedValueOnce(initial);
    mount('OWNER');
    const revoke = await screen.findByRole('button', { name: '停用目前版本' });
    typeReason('核對停用');
    post.mockImplementationOnce(async (_: string, body: { id: string; reason: string }) => {
        get.mockResolvedValueOnce({ status: 200, data: { success: true, data: {
            ...initial.data.data, active: null,
            events: [{ ...first, kind: 'REVOKE', revision: 3, rules: null, id: body.id, reason: body.reason,
                proposal_id: proposal }, ...initial.data.data.events],
        } } });
        return { status: 200, data: { success: true, data: { id: body.id, revision: 3 } } };
    });
    fireEvent.click(revoke);
    expect(await screen.findByText(/已核對原操作與異動紀錄 #3/)).toBeVisible();
    expect(post.mock.calls[0][1]).toMatchObject({ expectedRevision: 2, kind: 'REVOKE', proposalId: proposal });
    expect(sessionStorage.length).toBe(0);
});
