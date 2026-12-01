import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LegacyCheckoutNotice from '../components/LegacyCheckoutNotice';
import { hasLegacyPendingCheckout } from '../services/offlineQueue';

vi.mock('../services/offlineQueue', () => ({ hasLegacyPendingCheckout: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('directs the operator to reconciliation and offers no dispatch action', async () => {
  vi.mocked(hasLegacyPendingCheckout).mockResolvedValue(true);
  render(<LegacyCheckoutNotice />);
  const notice = await screen.findByRole('complementary', { name: '舊版交易核對' });
  expect(notice.textContent).toContain('原經手人與管理員核對當班訂單及付款紀錄');
  expect(screen.queryByRole('button')).toBeNull();
});

it('keeps a failed read distinct from an empty terminal and can retry the read', async () => {
  vi.mocked(hasLegacyPendingCheckout).mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValueOnce(true);
  render(<LegacyCheckoutNotice />);
  fireEvent.click(await screen.findByRole('button', { name: '重新檢查本機紀錄' }));
  await screen.findByText(/原經手人與管理員/);
  expect(hasLegacyPendingCheckout).toHaveBeenCalledTimes(2);
});
