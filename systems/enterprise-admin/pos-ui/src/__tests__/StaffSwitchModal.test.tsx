import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import StaffSwitchModal from '../components/StaffSwitchModal';
import { PosStaff } from '../api/pos';

const staffList: PosStaff[] = [
  { id: 's1', fullName: 'Alice Chen', email: 'alice@example.com', employeeCode: 'A001' },
  { id: 's2', fullName: 'Bob Lin', email: 'bob@example.com', employeeCode: 'B002' },
];

function setup(overrides = {}) {
  const props = {
    staffList,
    currentStaffId: 's1',
    onSelect: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  render(<StaffSwitchModal {...props} />);
  return props;
}

describe('StaffSwitchModal', () => {
  it('filters by name and ignores credentials supplied by older responses', async () => {
    const user = userEvent.setup();
    setup();
    const input = screen.getByRole('textbox');

    expect(screen.queryByText(/A001|B002|example.com/)).not.toBeInTheDocument();
    await user.type(input, 'bob');
    expect(screen.getByRole('button', { name: /Bob Lin/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Alice Chen/ })).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'alice@example.com');
    expect(screen.queryByRole('button', { name: /Alice Chen/ })).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'B002');
    expect(screen.queryByRole('button', { name: /Bob Lin/ })).not.toBeInTheDocument();
  });

  it('selects the only filtered staff when Enter is pressed', async () => {
    const user = userEvent.setup();
    const props = setup();

    await user.type(screen.getByRole('textbox'), 'Bob{Enter}');

    expect(props.onSelect).toHaveBeenCalledWith('s2');
  });

  it('identifies namesakes without selecting one on Enter', async () => {
    const user = userEvent.setup();
    const props = setup({ staffList: staffList.map(row => ({ ...row, fullName: '王小華' })) });
    await user.type(screen.getByRole('textbox'), '王小華{Enter}');
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /王小華.*s1/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /王小華.*s2/ }));
    expect(props.onSelect).toHaveBeenCalledWith('s2');
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    const props = setup();

    await user.keyboard('{Escape}');

    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('keeps the current salesperson during IME selection (%j)', ime => {
    const props = setup({ staffList: [{ ...staffList[0], fullName: '測試店員' }] });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '測試' } });
    for (const key of ['Enter', 'Escape']) {
      expect(fireEvent.keyDown(input, { key, ...ime })).toBe(true);
    }
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('selects staff when a row is clicked', async () => {
    const user = userEvent.setup();
    const props = setup();

    await user.click(screen.getByRole('button', { name: /Bob Lin/ }));

    expect(props.onSelect).toHaveBeenCalledWith('s2');
  });
});
