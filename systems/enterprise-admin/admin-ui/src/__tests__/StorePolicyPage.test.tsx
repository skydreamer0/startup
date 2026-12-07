import '@testing-library/jest-dom/vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,it,expect,vi} from 'vitest';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {AuthContext,type AuthContextType} from '../hooks/authContext';
import StorePolicyPage from '../pages/StorePolicyPage';
const {get,post}=vi.hoisted(()=>({get:vi.fn(),post:vi.fn()}));
vi.mock('../api/client',()=>({default:{get,post}}));
afterEach(()=>{cleanup();vi.clearAllMocks()});
const rules={schema:1,refund:{windowDays:7,partial:true,afterWindow:'OWNER_WITH_REASON'},closing:{},returns:{}};
const mount=(office:string)=>{
 get.mockResolvedValue({data:{data:{office,defaults:rules,active:null,events:[{id:'proposal',kind:'PROPOSE',revision:1,rules,reason:'初次',actor_id:'a',recorded_at:'2026-12-01T00:00:00Z'}]}}});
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
 const body=post.mock.calls[0][1];expect(body).toMatchObject({kind:'ACTIVATE',proposalId:'proposal',reason:'核准原案'});
 expect(body).not.toHaveProperty('rules');
});
