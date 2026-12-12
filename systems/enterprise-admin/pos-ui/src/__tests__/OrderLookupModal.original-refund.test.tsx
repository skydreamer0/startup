import '@testing-library/jest-dom/vitest';
import {render,screen,fireEvent,cleanup,waitFor,act} from '@testing-library/react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {afterEach,expect,it,vi} from 'vitest';
import OrderLookupModal from '../components/OrderLookupModal';
import {AxiosHeaders} from 'axios';
import api from '../api/client';
import {posApi} from '../api/pos';
import {useCheckoutRecoveryStore as store} from '../store/checkoutRecoveryStore';

const scope='synthetic-store:supervisor', number='POS-20261206-00001';
const productId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const order = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orderNumber:number, status:'completed',
  financePolicyVersion:'RC1:cccccccc-cccc-4ccc-8ccc-cccccccccccc', paymentMethod:'CASH',
  totalAmount:'20.0001', discountAmount:'0', createdAt:'2026-12-06T10:11:12.321Z',
  items:[{id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd', productId, quantity:1, unitPrice:'20.0001',
    finalUnitPrice:'20.0001', product:{id:productId, name:'合成品', sku:'DEMO'}}],
};
let qc:QueryClient;
function form(){
  qc=new QueryClient({defaultOptions:{queries:{retry:false}}});
  vi.spyOn(posApi,'getTodayOrders').mockImplementation(async()=>({data:{success:true,data:[]},status:200,statusText:'OK',headers:{},config:{headers:new AxiosHeaders()}}));
  localStorage.setItem('pos_accessToken','synthetic');store.setState({scope});
  const onOpen=vi.fn(), post=vi.spyOn(api,'post');
  render(<QueryClientProvider client={qc}><OrderLookupModal checkoutScope={scope} onRefund={onOpen} onClose={()=>{}}/></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button',{name:'跨日或其他班別的退款'}));
  const type=(value:string)=>fireEvent.change(screen.getByLabelText('收據上的完整原單號'),{target:{value}});
  const submit=()=>fireEvent.click(screen.getByRole('button',{name:'查原單並開啟核對'}));return {type,submit,onOpen,post};
}
afterEach(()=>{cleanup();qc.clear();store.setState({scope:null});localStorage.clear();vi.restoreAllMocks();});
it('requires the complete receipt number, queries only one exact number and opens the existing confirmation without a write',async()=>{
  const get=vi.spyOn(api,'get').mockResolvedValue({status:200,data:{success:true,data:{...order, customerId:'private',
    items:[{...order.items[0], product:{...order.items[0].product, cost:'private'}}]}}}),f=form();
  f.type('POS-2026');f.submit();expect(get).not.toHaveBeenCalled();
  f.type(number);expect(get).not.toHaveBeenCalled();f.submit();
  await waitFor(()=>expect(f.onOpen).toHaveBeenCalledWith(order));expect(f.post).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledWith('/pos/refund-original',expect.objectContaining({params:{orderNumber:number},headers:{'Cache-Control':'no-store'}}));
});
it.each(['missing','different-number'])('fails closed on %s and retains no result',async(mode)=>{
  const get=vi.spyOn(api,'get');
  if(mode==='missing')get.mockRejectedValue(Error());else get.mockResolvedValue({status:200,data:{success:true,data:{...order,orderNumber:'POS-20261206-99999'}}});
  const f=form();f.type(number);f.submit();expect(await screen.findByRole('alert')).toHaveTextContent('查不到可核對的原單');expect(f.onOpen).not.toHaveBeenCalled();expect(f.post).not.toHaveBeenCalled();
});
it('discards an outstanding response after switching scope',async()=>{
  let finish!:()=>void;
  vi.spyOn(api,'get').mockImplementation(()=>new Promise(resolve=>{finish=()=>resolve({data:{success:true,data:order},status:200,statusText:'OK',headers:{},config:{headers:new AxiosHeaders()}});}));
  const f=form();f.type(number);f.submit();
  await act(async()=>{store.setState({scope:'other-store'});finish();});expect(f.onOpen).not.toHaveBeenCalled();expect(f.post).not.toHaveBeenCalled();
});

it.each([
  { ...order, status:'pending' },
  { ...order, id:'bad-id' },
  { ...order, totalAmount:'20.00001' },
  { ...order, financePolicyVersion:'TEST_ONLY_V1' },
  { ...order, items:[] },
  { ...order, items:[...order.items, ...order.items] },
  { ...order, items:[{ ...order.items[0], productId:order.id }] },
])('does not open a malformed or ineligible original, case %#', async invalid => {
  vi.spyOn(api,'get').mockResolvedValue({status:200,data:{success:true, data:invalid}});
  const f=form(); f.type(number); f.submit();
  expect(await screen.findByRole('alert')).toHaveTextContent('查不到可核對的原單');
  expect(f.onOpen).not.toHaveBeenCalled();
  expect(f.post).not.toHaveBeenCalled();
});

it('does not open an original order from an accepted but unfinished response',async()=>{
  vi.spyOn(api,'get').mockResolvedValue({status:202,data:{success:true,data:order}});
  const f=form();f.type(number);f.submit();
  await screen.findByRole('alert');
  expect(f.onOpen).not.toHaveBeenCalled();
  expect(f.post).not.toHaveBeenCalled();
});
