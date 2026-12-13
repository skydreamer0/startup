import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';
import type { PosOrderSummary } from '../api/pos';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import OrderLookupModal from '../components/OrderLookupModal';
import { AxiosHeaders } from 'axios';
import { posApi } from '../api/pos';
let client:QueryClient;
afterEach(()=>{cleanup();client?.clear();vi.restoreAllMocks();});
const order: PosOrderSummary = { id:'synthetic-order', orderNumber:'SYN-001', status:'completed', paymentMethod:'CASH', createdAt:new Date().toISOString(), totalAmount:'20', discountAmount:'0', items:[{id:'item', productId:'product', product:{id:'product',sku:'SYNTHETIC',name:'Synthetic item'}, quantity:1,unitPrice:'20',finalUnitPrice:'20'}] };
function mount(input:PosOrderSummary=order){client=new QueryClient({defaultOptions:{queries:{retry:false}}});vi.spyOn(posApi,'getTodayOrders').mockResolvedValue({data:{success:true,data:[input]},status:200,statusText:'OK',headers:{},config:{headers:new AxiosHeaders()}});const close=vi.fn(),refund=vi.fn();render(<QueryClientProvider client={client}><OrderLookupModal checkoutScope="tenant:cashier" onClose={close} onRefund={refund}/></QueryClientProvider>);return{close,refund};}
it('lookup entry is a named dialog with an explicit search label and close name',async()=>{mount();await screen.findByText('SYN-001');expect(screen.getByRole('dialog',{name:'今日訂單'})).toHaveAttribute('aria-modal','true');expect(screen.getByRole('textbox',{name:'搜尋今日訂單'})).toHaveFocus();expect(screen.getByRole('button',{name:'關閉今日訂單'})).toBeVisible();});
it('resolved query row exposes a native keyboard disclosure before the refund action',async()=>{const x=mount();await screen.findByText('SYN-001');const button=screen.getByRole('button',{name:/SYN-001/});expect(button).toHaveAttribute('aria-expanded','false');expect(screen.queryByRole('button',{name:'退款此訂單'})).not.toBeInTheDocument();fireEvent.click(button);expect(button).toHaveAttribute('aria-expanded','true');fireEvent.click(screen.getByRole('button',{name:'退款此訂單'}));expect(x.refund).toHaveBeenCalledWith(order);expect(posApi.getTodayOrders).toHaveBeenCalledTimes(1);});
it('Escape cancels lookup without ever choosing a refund',async()=>{const x=mount();await screen.findByText('SYN-001');fireEvent.keyDown(screen.getByRole('textbox'),{key:'Escape'});expect(x.close).toHaveBeenCalledTimes(1);expect(x.refund).not.toHaveBeenCalled();});

it('preserves search → today’s row → refund, with a separate keyboard path to historical lookup',async()=>{
  const user=userEvent.setup(),x=mount();
  const row=await screen.findByRole('button',{name:/展開訂單 SYN-001/}),search=screen.getByRole('textbox',{name:'搜尋今日訂單'});
  const other=screen.getByRole('button',{name:'跨日或其他班別的退款'});
  expect(search).toHaveFocus();
  await user.tab();expect(row).toHaveFocus();
  await user.keyboard('{Enter}');await user.tab();
  expect(screen.getByRole('button',{name:'退款此訂單'})).toHaveFocus();
  await user.tab({shift:true});expect(row).toHaveFocus();
  await user.tab({shift:true});expect(search).toHaveFocus();
  await user.tab({shift:true});expect(other).toHaveFocus();
  await user.keyboard('{Enter}');await user.tab();
  expect(screen.getByRole('textbox',{name:'收據上的完整原單號'})).toHaveFocus();
  expect(x.refund).not.toHaveBeenCalled();
});

it.each([
  ['189.05', '63.0167', 3, '189.05', '189.0501'],
  ['20.0000', '10.0000', 2, '20', '20'],
])('displays the original saved total %s and line amount without whole-dollar rounding',async(totalAmount,price,count,total,line)=>{
  const snapshot={...order,totalAmount:String(totalAmount),items:[{...order.items[0],quantity:Number(count),finalUnitPrice:String(price)}]};
  mount(snapshot);const row=await screen.findByRole('button',{name:/展開訂單/});
  expect(row).toHaveTextContent('$'+total);fireEvent.click(row);
  expect(screen.getByText('品項明細（單價 × 數量，未分攤整單折扣）')).toBeVisible();
  const amounts=screen.getAllByText(/^\$[\d.]+$/).map(element=>element.textContent);
  expect(amounts).toEqual(['$'+total,'$'+line]);
});

it.each([
  ['partially_refunded', '本機已登記部分退款', true],
  ['refunded', '本機已登記全額退款', false],
  ['unpaid', '本機未收款', false],
  [undefined, '原單未提供付款狀態，請核對付款與退款紀錄。', true],
] as const)('distinguishes the local %s ledger from the original card total', async (paymentStatus, note, canOpen) => {
  const original = { ...order, totalAmount: '100', paymentMethod: 'CARD', paymentStatus };
  const { refund } = mount(original);
  const row = await screen.findByRole('button', { name: /展開訂單/ });
  expect(row).toHaveTextContent('原單金額$100');
  expect(row).toHaveAccessibleDescription(new RegExp(note));
  if (paymentStatus?.endsWith('refunded')) {
    expect(row).toHaveAccessibleDescription(/外部退款狀態未確認/);
  }
  fireEvent.click(row);
  const button = screen.queryByRole('button', { name: '退款此訂單' });
  expect(Boolean(button)).toBe(canOpen);
  if (canOpen) {
    fireEvent.click(button!);
    expect(refund).toHaveBeenCalledWith(original);
  } else expect(refund).not.toHaveBeenCalled();
});

it('labels lines rather than units in the F7 row and keeps the original items', async () => {
  const original = { ...order, totalAmount: '50', items: [
    { ...order.items[0], quantity: 2 },
    { ...order.items[0], id: 'item-2', productId: 'other', product: { id: 'other', sku: 'OTHER', name: 'Other item' },
      quantity: 1, unitPrice: '10', finalUnitPrice: '10' },
  ] };
  const { refund } = mount(original);
  const row = await screen.findByRole('button', { name: /展開訂單 SYN-001/ });
  expect(row).toHaveTextContent('2 筆明細');
  expect(row).not.toHaveTextContent('2 件');
  expect(row).toHaveAccessibleDescription(/2 筆明細/);
  expect(row).toHaveTextContent('原單金額$50');
  fireEvent.click(row);
  expect(screen.getByText('Synthetic item × 2')).toBeVisible();
  expect(screen.getByText('Other item × 1')).toBeVisible();
  expect(refund).not.toHaveBeenCalled();
});

it('does not turn missing line detail into a zero-quantity claim', async () => {
  mount({ ...order, items: [] });
  const row = await screen.findByRole('button', { name: /展開訂單 SYN-001/ });
  expect(row).toHaveTextContent('0 筆明細');
  expect(row).not.toHaveTextContent('0 件');
});
