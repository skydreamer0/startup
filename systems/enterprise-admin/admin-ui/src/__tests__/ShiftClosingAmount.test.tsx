import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import ShiftListPage from '../pages/Shifts/ShiftListPage';

const {close,getAll}=vi.hoisted(()=>({close:vi.fn(),getAll:vi.fn()}));
vi.mock('../api/shifts',()=>({shiftsApi:{getAll,close}}));
const auth: AuthContextType = {
  user: { id: 'reader', email: 'test@example.invalid', fullName: 'Reader', roles: [], permissions: ['read:shifts', 'manage:shifts'] },
  loading: false, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn(), hasPermission: () => true,
};
function mount(client: QueryClient) {
  return render(<QueryClientProvider client={client}><AuthContext.Provider value={auth}><ShiftListPage/></AuthContext.Provider></QueryClientProvider>);
}
afterEach(()=>{cleanup();vi.clearAllMocks();});

it.each(['189.05','189.0501'])('submits a counted four-place drawer amount natively: %s',async value=>{
  const client=new QueryClient();
  try{
    getAll.mockResolvedValue({data:[{id:'synthetic-shift',staffId:'synthetic-staff',
      openedAt:'2026-12-06T08:00:00Z',openingCash:'0.0001',status:'OPEN'}]});
    mount(client);
    expect(await screen.findByText('$0.0001')).toBeVisible();
    const region=await screen.findByRole('region',{name:'班別清單，可水平捲動'});
    expect(region).toHaveAttribute('tabindex','0');
    fireEvent.click(await screen.findByRole('button',{name:'交班'}));
    const amount=screen.getByRole<HTMLInputElement>('spinbutton',{name:'收班金額'});
    fireEvent.change(amount,{target:{value:'189.05001'}});
    expect(amount.validity.stepMismatch).toBe(true);
    fireEvent.change(amount,{target:{value}});
    expect(amount.checkValidity()).toBe(true);
    expect(amount.validity.stepMismatch).toBe(false);
    fireEvent.click(screen.getByRole('button',{name:'確認交班'}));
    await waitFor(()=>expect(close).toHaveBeenCalledWith('synthetic-shift',{closingCash:Number(value),notes:undefined}));
  }finally{client.clear();}
});

it('hides inaccessible shifts instead of reporting an empty list or retaining a stale drawer', async () => {
  const client = new QueryClient();
  try {
    getAll.mockResolvedValueOnce({ data: [{ id: 's', staffId: 'private-staff', openedAt: '2028-02-29T00:00:00Z',
      openingCash: '0.0001', status: 'OPEN' }] });
    mount(client);
    await screen.findByText('private-staff');
    getAll.mockRejectedValue({ response: { status: 403 } });
    await client.invalidateQueries({ queryKey: ['shifts'] });
    await screen.findByRole('button', { name: '重新查詢班別' });
    expect(screen.queryByText('private-staff')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '交班' })).not.toBeInTheDocument();
    expect(screen.queryByText(/目前沒有班別/)).not.toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
  } finally { client.clear(); }
});
