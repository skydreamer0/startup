import '@testing-library/jest-dom/vitest';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import POSLoginPage from '../pages/POSLoginPage';
import api from '../api/client';

vi.mock('../api/client', () => ({ default: { post: vi.fn() } }));
beforeEach(() => {
  localStorage.clear();
  vi.mocked(api.post).mockReset();
  // jsdom cannot perform the unchanged full-page navigation. Native QA owns that assertion.
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function fillAndSubmit(value = 'SYNTHETIC-EMPLOYEE') {
  fireEvent.change(screen.getByTestId('login-employee-code-input'), { target: { value } });
  fireEvent.click(screen.getByTestId('login-submit-button'));
}
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  vi.mocked(api.post).mockImplementation(() => new Promise((yes, no) => { resolve = yes; reject = no; }) as ReturnType<typeof api.post>);
  return { resolve: (body: unknown) => resolve({ status: 200, data: body }), reject: (error: Error) => reject(error) };
}
const staff = { id: 'synthetic-staff', fullName: '合成店員' };
const success = (token = 'synthetic-valid-session') => ({ success: true, data: { accessToken: token, user: staff } });
const manager = {
  accessToken: 'synthetic-manager-session', refreshToken: 'synthetic-admin-refresh',
  user: { id: 'synthetic-manager', fullName: '合成管理員', email: 'manager@example.test' },
};
function submitManager() {
  fireEvent.click(screen.getByRole('button', { name: '門市帳號密碼登入' }));
  fireEvent.change(screen.getByLabelText('密碼'), { target: { value: 'synthetic' } });
  fillAndSubmit('  manager@example.test  ');
}
const settle = async (action: () => void) => { await act(async () => { action(); await Promise.resolve(); }); };

it('existing employee-code textbox has a programmatic accessible name and initial focus', () => {
  render(<POSLoginPage />);
  expect(screen.getByRole('textbox', { name: '員工條碼 / 員工代碼' })).toHaveFocus();
});

it('blank input cannot dispatch, and the real request retains trimmed code and an abort signal', () => {
  deferred(); render(<POSLoginPage />); fillAndSubmit('   ');
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  expect(api.post).not.toHaveBeenCalled();
  fillAndSubmit('  SYNTHETIC-EMPLOYEE  ');
  expect(api.post).toHaveBeenCalledWith('/pos/staff-login', { employeeCode: 'SYNTHETIC-EMPLOYEE' }, { signal: expect.any(AbortSignal) });
});

it('repeated Enter and click while pending dispatch exactly one request', () => {
  deferred(); render(<POSLoginPage />); fillAndSubmit();
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  fireEvent.click(screen.getByTestId('login-submit-button'));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('textbox')).toBeDisabled();
  expect(screen.getByTestId('login-submit-button')).toHaveTextContent('登入中');
});

it.each([{ isComposing: true }, { keyCode: 229 }])('waits for a separate Enter after IME confirmation (%j)', ime => {
  deferred();
  render(<POSLoginPage />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '試用店員' } });
  expect(fireEvent.keyDown(input, { key: 'Enter', ...ime })).toBe(true);
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(api.post).toHaveBeenCalledOnce();
});

it.each(['resolve', 'reject'] as const)('unmount aborts the request and an adapter ignoring cancellation cannot publish a late %s', async outcome => {
  const pending = deferred(); const view = render(<POSLoginPage />); fillAndSubmit();
  const signal = vi.mocked(api.post).mock.calls[0][2]?.signal as AbortSignal;
  view.unmount(); expect(signal.aborted).toBe(true);
  localStorage.setItem('pos_accessToken', 'synthetic-new-session');
  await settle(() => outcome === 'resolve' ? pending.resolve(success('synthetic-stale-session')) : pending.reject(new Error('synthetic late failure')));
  expect(localStorage.getItem('pos_accessToken')).toBe('synthetic-new-session');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it.each(['resolve', 'reject'] as const)('another session created while mounted is not replaced or given a stale %s error', async outcome => {
  const pending = deferred(); render(<POSLoginPage />); fillAndSubmit();
  localStorage.setItem('pos_accessToken', 'synthetic-new-session');
  await settle(() => outcome === 'resolve' ? pending.resolve(success('synthetic-stale-session')) : pending.reject(new Error('synthetic late failure')));
  expect(localStorage.getItem('pos_accessToken')).toBe('synthetic-new-session');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).not.toBeDisabled();
});

it.each([
  undefined, null, {}, { success: true }, { success: true, data: {} },
  ...[null, '', '  ', 1, {}, false].map(accessToken => ({ success: true, data: { accessToken, user: staff } })),
  { success: false, data: success().data }, { success: 'true', data: success().data },
  { success: true, data: { accessToken: 'synthetic-session' } },
  { ...success(), version: 2 },
  { success: true, data: { ...success().data, schemaVersion: 2 } },
  { success: true, data: { ...success().data, user: { ...staff, resultVersion: 2 } } },
])('malformed or unsuccessful body cannot publish an authenticated session (%j)', async body => {
  vi.mocked(api.post).mockResolvedValue({ status: 200, data: body } as never);
  render(<POSLoginPage />); fillAndSubmit(); await settle(() => {});
  expect(localStorage.getItem('pos_accessToken')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('登入失敗');
  expect(screen.getByRole('textbox')).toHaveValue('');
});

it.each(['staff', 'manager'])('an HTTP 202 is not a completed %s login even with a valid body', async mode => {
  const data = mode === 'staff' ? success() : { success: true, data: manager };
  vi.mocked(api.post).mockResolvedValueOnce({ status: 202, data } as never);
  render(<POSLoginPage />);
  if (mode === 'staff') fillAndSubmit();
  else submitManager();
  await settle(() => {});
  expect(localStorage.getItem('pos_accessToken')).toBeNull();
  expect(screen.getByRole('alert')).toHaveTextContent('登入失敗');
  expect(api.post).toHaveBeenCalledTimes(1);
});

it('a valid response is accepted under StrictMode without modifying the token value', async () => {
  vi.mocked(api.post).mockResolvedValue({ status: 200, data: success('synthetic-exact-token') } as never);
  render(<StrictMode><POSLoginPage /></StrictMode>); fillAndSubmit(); await settle(() => {});
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem('pos_accessToken')).toBe('synthetic-exact-token');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('accepts a manager through the existing admin endpoint and keeps only the POS access token', async () => {
  localStorage.setItem('pending-command', 'keep');
  vi.mocked(api.post).mockResolvedValueOnce({ status: 200, data: { success: true, data: manager } } as never);
  render(<StrictMode><POSLoginPage /></StrictMode>); submitManager(); await settle(() => {});
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith('/auth/login', { email: manager.user.email, password: 'synthetic' },
    { signal: expect.any(AbortSignal) });
  expect(localStorage.getItem('pos_accessToken')).toBe(manager.accessToken);
  expect(localStorage.getItem('pending-command')).toBe('keep');
  expect(localStorage.length).toBe(2);
  expect(JSON.stringify(sessionStorage)).not.toContain(manager.refreshToken);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it.each([
  { success: true, data: { ...manager, user: { ...manager.user, email: 'other@example.test' } } },
  { success: true, data: { ...manager, refreshToken: undefined } },
  { success: true, resultVersion: 2, data: manager },
  { success: true, data: { ...manager, user: { ...manager.user, version: 2 } } },
  success(),
])('does not publish an incomplete, incompatible or unrelated manager response', async body => {
  localStorage.setItem('pending-command', 'keep');
  vi.mocked(api.post).mockResolvedValueOnce({ status: 200, data: body } as never);
  render(<POSLoginPage />); submitManager(); await settle(() => {});
  expect(screen.getByRole('alert')).toHaveTextContent('登入失敗，請確認帳號與密碼');
  expect(screen.getByLabelText('密碼')).toHaveValue('');
  expect(localStorage.getItem('pos_accessToken')).toBeNull();
  expect(localStorage.getItem('pending-command')).toBe('keep');
  expect(localStorage.length).toBe(1);
});

it('ordinary error resets the code, restores focus, and a fresh retry can succeed', async () => {
  vi.useFakeTimers();
  vi.mocked(api.post).mockRejectedValueOnce(new Error('synthetic failure')).mockResolvedValueOnce({ status: 200, data: success() } as never);
  render(<POSLoginPage />); fillAndSubmit(); await settle(() => {});
  expect(screen.getByRole('alert')).toHaveTextContent('登入失敗');
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  expect(screen.getByRole('textbox')).toHaveFocus();
  fillAndSubmit(); await settle(() => {});
  expect(localStorage.getItem('pos_accessToken')).toBe('synthetic-valid-session');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('the owned error focus timer cannot focus an unmounted or newly pending view', async () => {
  vi.useFakeTimers(); vi.mocked(api.post).mockRejectedValueOnce(new Error('synthetic failure'));
  const view = render(<POSLoginPage />); fillAndSubmit(); await settle(() => {});
  const oldFocus = vi.spyOn(screen.getByRole('textbox'), 'focus');
  view.unmount(); await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(oldFocus).not.toHaveBeenCalled();
  deferred(); render(<POSLoginPage />); fillAndSubmit();
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(screen.getByRole('textbox')).toBeDisabled();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
