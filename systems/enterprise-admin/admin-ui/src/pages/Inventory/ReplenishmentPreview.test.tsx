import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplenishmentPreview } from './ReplenishmentPreview';

type Item = ComponentProps<typeof ReplenishmentPreview>['item'];
const observedAt = '2026-12-31T16:00:00Z';
const current: Item = {
    sku: 'MIXED', unit: '顆', quality: 'confirmed', book: 100, sellable: 50,
    reserved: 30, quarantine: 20, blocked: 0, expired: 0, upcoming: 100, next: '2027-01-12',
    bookState: 'nonzero', sellableState: 'nonzero',
    reasons: ['RESERVED', 'QUARANTINED', 'NEAR_EXPIRY', 'SAFETY_SCOPE_UNKNOWN'],
};

afterEach(cleanup);

describe('補貨試算對工作台傳入的單品再做檢查', () => {
    it('offers an empty target for consistent observations', () => {
        render(<ReplenishmentPreview item={current} observedAt={observedAt} revalidate={vi.fn()} />);
        expect(screen.getByRole('textbox')).toHaveValue('');
    });

    it.each([
        ['2026-12-31T15:59:59.999Z', '2027-01-01', 100],
        [observedAt, '2027-01-02', 100],
        [observedAt, '2027-01-31', 100],
        [observedAt, '2027-02-01', 0],
        ['2028-02-28T03:00:00Z', '2028-02-29', 100],
    ] as const)('uses the Taipei snapshot day and the inclusive 30-day boundary %s %s %i', (at, next, upcoming) => {
        const reasons = current.reasons.filter(code => upcoming || code !== 'NEAR_EXPIRY');
        render(<ReplenishmentPreview item={{ ...current, next, upcoming, reasons }} observedAt={at} revalidate={vi.fn()} />);
        expect(screen.getByRole('textbox')).toHaveValue('');
    });

    it.each(['2026-12-30T16:00:00Z', '2026-12-31T16:00:00Z', 'bad', '2026-02-29T00:00:00Z'])(
        'rejects a same-day, past or malformed expiry observation %s', at => {
            render(<ReplenishmentPreview item={{ ...current, next: '2026-12-31' }} observedAt={at} revalidate={vi.fn()} />);
            expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        });

    it('keeps a confirmed physical zero distinct from an unaccounted shortfall', () => {
        const zero: Item = { ...current, book: 0, sellable: 0, reserved: 0, quarantine: 0, blocked: 0,
            expired: 0, upcoming: 0, next: null, reasons: ['SAFETY_SCOPE_UNKNOWN'], bookState: 'zero', sellableState: 'zero' };
        render(<ReplenishmentPreview item={zero} observedAt={observedAt} revalidate={vi.fn()} />);
        expect(screen.getByRole('textbox')).toHaveValue('');
    });

    // Exercise the component directly even if a newer overview reader already
    // rejects the observation before rendering the entire workbench.
    it.each<Partial<Item>>([
        { sellable: null }, { sellable: -2 }, { sellableState: 'unknown' },
        { sellable: 0 }, { sellableState: 'zero' }, { sellable: 0, sellableState: 'zero' }, { sellable: 49 },
        { next: '2027-01-01' }, { next: '2027-02-01' }, { next: '2027-02-29' },
        { reasons: ['RESERVED', 'QUARANTINED'] }, { reasons: [...current.reasons, 'RESERVED'] },
        { reserved: Number.MAX_SAFE_INTEGER - 1, quarantine: 0, book: Number.MAX_SAFE_INTEGER,
          sellable: 0, sellableState: 'zero', reasons: ['RESERVED', 'NEAR_EXPIRY'] },
    ])('withholds stale input, results and revalidation on contradictory saleable state %j', patch => {
        const revalidate = vi.fn(async () => true);
        render(<ReplenishmentPreview item={{ ...current, ...patch }} observedAt={observedAt} revalidate={revalidate} />);
        expect(screen.getByRole('status')).toHaveTextContent('庫存資料待核對，暫時無法試算');
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.queryByText(/可售缺口/)).not.toBeInTheDocument();
        expect(revalidate).not.toHaveBeenCalled();
    });
});
