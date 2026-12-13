import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import StoreDayPanel from '../pages/Shifts/StoreDayPanel';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));
const id = '11111111-1111-4111-8111-111111111111';
const closeId = '22222222-2222-4222-8222-222222222222';
const fingerprint = '1'.repeat(64);
const ledger = {
  version: 2, storeId: 'here', page: 1, pageSize: 50, total: 0, events: [],
  paid: '0', refunded: '0', netCash: '0', unresolved: 0, fingerprint, changedAfterClose: false,
};
const close = { closedId: closeId, closedAt: '2028-03-01T01:00:00+08:00' };
const ok = (data: unknown) => ({ status: 200, data: { success: true, data } });
const empty = { closeId, fingerprint, originalCashNet: '0', amendedCashNet: '0', entries: [] };
const command = {
  id, closeId, fingerprint, expectedRevision: 0,
  correctedCashNet: '-0.0001', evidenceRef: '0011', reason: 'Recount',
};
const matching = {
  id, userId: 'owner', oldValue: '0', createdAt: close.closedAt, reason: command.reason,
  version: { revision: 1, cashNet: command.correctedCashNet, evidenceRef: command.evidenceRef },
};
let client: QueryClient;
let closed: boolean;
let history: unknown;
let randomId: ReturnType<typeof vi.fn>;

function mount(write = true) {
  const permissions = ['read:shifts', ...(write ? ['manage:shifts'] : [])];
  const auth: AuthContextType = {
    user: { id: 'owner', fullName: 'Synthetic', roles: [], permissions, email: 'synthetic@example.test' },
    loading: false, login: vi.fn(), demoLogin: vi.fn(), logout: vi.fn(),
    hasPermission: permission => permissions.includes(permission),
  };
  return render(<QueryClientProvider client={client}><AuthContext.Provider value={auth}><StoreDayPanel /></AuthContext.Provider></QueryClientProvider>);
}
beforeEach(() => {
  vi.resetAllMocks();
  randomId = vi.fn(() => id);
  vi.stubGlobal('crypto', { randomUUID: randomId });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  closed = true;
  history = empty;
  http.get.mockImplementation(async (path: string) => {
    if (path.endsWith('/corrections')) return ok(history);
    return ok({ ...ledger, date: path.split('/').pop(), ...(closed ? close : { closedId: null, closedAt: null }) });
  });
});
afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function showHistory() {
  fireEvent.click(await screen.findByRole('button', { name: '關帳後更正與稽核紀錄' }));
  await screen.findByText(/原始日結現金淨額/);
}
async function submit() {
  await showHistory();
  fireEvent.change(screen.getByLabelText(/實核現金淨額/), { target: { value: command.correctedCashNet } });
  fireEvent.change(screen.getByLabelText('憑據編號'), { target: { value: ' 0011 ' } });
  fireEvent.change(screen.getByLabelText('更正原因'), { target: { value: ' Recount ' } });
  fireEvent.click(screen.getByRole('button', { name: '負責人核准並附加更正' }));
  await screen.findByText(/未確認更正/);
}

describe('explicit store-day recovery', () => {
  it('freezes one original command and manually retries only that body after a lost reply', async () => {
    http.post.mockRejectedValueOnce(new Error('Reply lost')).mockResolvedValueOnce(ok({ id, revision: 1 }));
    mount();
    await submit();
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('憑據編號')).toHaveValue('0011');
    expect(screen.getByLabelText('憑據編號')).toBeDisabled();
    expect(screen.getByLabelText(/實核現金淨額/)).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重新讀取' }));
    await screen.findByText(/尚未查到完全相符/);
    expect(http.post).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '以原識別碼重送更正' }));
    await screen.findByText(/已確認更正/);
    expect(http.post.mock.calls[0][1]).toEqual(command);
    expect(http.post.mock.calls[0][2]).toEqual({ timeout: 15000, _retry: true });
    expect(http.post.mock.calls[1]).toEqual(http.post.mock.calls[0]);
    expect(randomId).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('憑據編號')).toHaveValue('');
  });

  it('refuses a receipt for another command and accepts a read-back only with the original actor, evidence and content', async () => {
    http.post.mockResolvedValueOnce(ok({ id: closeId, revision: 1 }));
    mount();
    await submit();
    for (const entry of [
      { ...matching, userId: 'other' }, { ...matching, reason: 'Other' },
      { ...matching, version: { ...matching.version, evidenceRef: 'other' } },
    ]) {
      history = { ...empty, amendedCashNet: matching.version.cashNet, entries: [entry] };
      const previous = http.get.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: '重新讀取' }));
      await waitFor(() => {
        expect(http.get.mock.calls.length).toBeGreaterThan(previous);
        expect(screen.getByRole('button', { name: '重新讀取' })).toBeEnabled();
      });
      expect(screen.getByLabelText('更正原因')).toBeDisabled();
      expect(screen.queryByText(/已在更正紀錄中核對/)).not.toBeInTheDocument();
    }
    history = { ...empty, amendedCashNet: matching.version.cashNet, entries: [matching] };
    fireEvent.click(screen.getByRole('button', { name: '重新讀取' }));
    await screen.findByText(/已在更正紀錄中核對/);
    expect(screen.getByLabelText('更正原因')).toBeEnabled();
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(randomId).toHaveBeenCalledTimes(1);
  });

  it('shows no correction form to a reader and suppresses a mismatched history', async () => {
    mount(false);
    await showHistory();
    expect(screen.queryByLabelText('更正原因')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '負責人核准並附加更正' })).not.toBeInTheDocument();
    history = { ...empty, closeId: id };
    fireEvent.click(screen.getByRole('button', { name: '重新讀取' }));
    await screen.findByText('無法讀取更正紀錄');
    expect(screen.queryByText(/原始日結現金淨額/)).not.toBeInTheDocument();
    expect(http.post).not.toHaveBeenCalled();
  });

  it('requires an explicit read following an unconfirmed close and does not post a second close', async () => {
    closed = false;
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    http.post.mockImplementation(async (path: string) => {
      closed = true;
      return ok({ ...ledger, date: path.split('/').slice(-2)[0], ...close, storeId: 'wrong' });
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '確認逐筆日結' }));
    await screen.findByText(/日結未獲確認/);
    expect(screen.getByRole('button', { name: '確認逐筆日結' })).toBeDisabled();
    expect(http.get).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重新核對當日明細' }));
    await screen.findByText('已確認日結');
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post.mock.calls[0][1]).toEqual({ fingerprint });
  });
});
