import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import POSLoginPage from '../pages/POSLoginPage';
import api from '../api/client';

vi.mock('../api/client', () => ({
  default: {
    post: vi.fn(),
  },
}));

const mockedPost = vi.mocked(api.post);

beforeEach(() => {
  mockedPost.mockReset();
});

describe('POSLoginPage', () => {
  it('keeps kiosk submit one Tab after the code and the other sign-in mode keyboard accessible', async () => {
    const user=userEvent.setup();render(<POSLoginPage/>);
    const code=screen.getByRole('textbox',{name:'員工條碼 / 員工代碼'});
    await user.type(code,'SYNTHETIC');
    await user.tab();
    const submit=screen.getByTestId('login-submit-button');
    expect(submit).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button',{name:'門市帳號密碼登入'})).toHaveFocus();
    await user.keyboard('{Enter}');
    const email=screen.getByRole('textbox',{name:'電子信箱'});
    await user.type(email,'cashier@example.test');
    await user.tab();
    const password=screen.getByLabelText('密碼');
    expect(password).toHaveFocus();
    await user.type(password,'synthetic');
    await user.tab();expect(submit).toHaveFocus();
    await user.tab();expect(screen.getByRole('button',{name:'改用員工條碼'})).toHaveFocus();
  });

  it('shows readable login copy and input label', () => {
    render(<POSLoginPage />);

    expect(screen.getByRole('heading', { name: 'PharmaSaaS POS' })).toBeInTheDocument();
    expect(screen.getByText('請掃描員工條碼或輸入員工代碼登入')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('員工條碼 / 員工代碼')).toBeInTheDocument();
    expect(screen.getByTestId('login-submit-button')).toBeDisabled();
  });

  it('shows a readable error when login fails', async () => {
    const user = userEvent.setup();
    mockedPost.mockRejectedValueOnce(new Error('bad code'));
    render(<POSLoginPage />);

    await user.type(screen.getByPlaceholderText('員工條碼 / 員工代碼'), 'BAD{Enter}');

    await waitFor(() => {
      expect(screen.getByText('登入失敗，請確認員工代碼後再試')).toBeInTheDocument();
    });
  });
});
