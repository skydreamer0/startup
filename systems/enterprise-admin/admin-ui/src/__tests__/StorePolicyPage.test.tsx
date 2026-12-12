import '@testing-library/jest-dom/vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,it,expect,vi} from 'vitest';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {AuthContext,type AuthContextType} from '../hooks/authContext';
import StorePolicyPage from '../pages/StorePolicyPage';
const {get,post}=vi.hoisted(()=>({get:vi.fn(),post:vi.fn()}));
vi.mock('../api/client',()=>({default:{get,post}}));
afterEach(()=>{cleanup();vi.clearAllMocks()});
const proposal='00000000-0000-4000-8000-000000000001';
const rules={schema:1,refund:{windowDays:7,partial:true,afterWindow:'OWNER_WITH_REASON',authority:'SUPERVISOR',
 tender:'SINGLE_ORIGINAL',physicalReturn:'SEPARATE'},closing:{timeZone:'Asia/Taipei',cutoff:'00:00',overnight:false,
 requireReconciliation:true,authority:'SUPERVISOR',correction:'OWNER_APPEND_ONLY'},returns:{destination:'QUARANTINE',release:false}};
const mount=(office:string)=>{
 get.mockResolvedValue({status:200,data:{success:true,data:{office,defaults:rules,active:null,events:[{id:proposal,kind:'PROPOSE',revision:1,
  rules,reason:'初次',actor_id:'a',tenant_id:'t',store_id:'t',proposal_id:null,recorded_at:'2026-12-01T00:00:00Z'}]}}});
 post.mockImplementation(async (_path:string,body:{id:string})=>({status:200,data:{success:true,data:{id:body.id,revision:2}}}));
 return render(<QueryClientProvider client={new QueryClient()}><AuthContext.Provider value={{user:{id:'a'},loading:false} as AuthContextType}><StorePolicyPage/></AuthContext.Provider></QueryClientProvider>);
};
it('can propose a scoped change but never offers supervisor activation',async()=>{
 mount('SUPERVISOR');fireEvent.change(await screen.findByLabelText(/購買日起/),{target:{value:'5'}});
 fireEvent.change(screen.getByLabelText(/異動原因/),{target:{value:'計畫試行'}});
 fireEvent.click(screen.getByText('儲存為新提案'));
 await waitFor(()=>expect(post).toHaveBeenCalledWith('/organization/operating-policy',expect.objectContaining({kind:'PROPOSE',expectedRevision:1,rules:expect.objectContaining({refund:expect.objectContaining({windowDays:5})})})));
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
