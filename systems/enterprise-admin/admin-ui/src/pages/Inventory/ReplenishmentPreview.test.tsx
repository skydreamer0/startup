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

    // Exercise the component directly even if a newer overview reader already
    // rejects the observation before rendering the entire workbench.
    it.each<Partial<Item>>([
        { sellable: null }, { sellable: -2 }, { sellableState: 'unknown' },
        { sellable: 0 }, { sellableState: 'zero' },
    ])('withholds stale input, results and revalidation on contradictory saleable state %j', patch => {
        const revalidate = vi.fn(async () => true);
        render(<ReplenishmentPreview item={{ ...current, ...patch }} observedAt={observedAt} revalidate={revalidate} />);
        expect(screen.getByRole('status')).toHaveTextContent('庫存資料待核對，暫時無法試算');
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(screen.queryByText(/可售缺口/)).not.toBeInTheDocument();
        expect(revalidate).not.toHaveBeenCalled();
    });
});
