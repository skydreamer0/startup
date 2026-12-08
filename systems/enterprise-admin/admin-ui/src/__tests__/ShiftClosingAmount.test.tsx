import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import ShiftListPage from '../pages/Shifts/ShiftListPage';

const {close}=vi.hoisted(()=>({close:vi.fn()}));
vi.mock('../api/shifts',()=>({shiftsApi:{getAll:async()=>({data:[{id:'synthetic-shift',staffId:'synthetic-staff',
  openedAt:'2026-12-06T08:00:00Z',openingCash:'0',status:'OPEN'}]}),close}}));
afterEach(()=>{cleanup();vi.clearAllMocks();});

it.each(['189.05','189.0501'])('submits a counted four-place drawer amount natively: %s',async value=>{
  const client=new QueryClient();
  try{
    render(<QueryClientProvider client={client}><ShiftListPage/></QueryClientProvider>);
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
