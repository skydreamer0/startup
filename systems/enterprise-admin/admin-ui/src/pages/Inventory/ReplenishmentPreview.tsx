import { useRef, useState, type FormEvent } from 'react';
import { inventoryOverviewData, inventoryOverviewItem } from '../../../../packages/contracts/src/v2/inventory-overview';
import type { InventoryOverviewItem } from '../../api/inventoryOverview';
import { quantity } from './InventoryWorkbenchDetails';

type Item = {
    sku: string; unit: string | null; quality: InventoryOverviewItem['dataQuality'];
    book: number | null; sellable: number | null; reserved: number | null; quarantine: number | null;
    blocked: number | null; expired: number | null; upcoming: number | null; next: string | null;
    bookState: InventoryOverviewItem['bookStockoutState'];
    sellableState: InventoryOverviewItem['sellableStockoutState'];
    reasons: string[];
};
type Props = { item: Item; observedAt: string; revalidate: () => Promise<boolean> };
const time = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const observations = new Set(['SAFETY_SCOPE_UNKNOWN', 'RESERVED', 'QUARANTINED', 'BLOCKED', 'EXPIRY_DAY_OR_PAST', 'NEAR_EXPIRY']);

function within(value: number | null, limit: number): value is number {
    return value !== null && Number.isSafeInteger(value) && value >= 0 && value <= limit;
}

const instant = inventoryOverviewData.shape.observedAt;
const calendarDay = inventoryOverviewItem.shape.nextExpiryDate.unwrap();
function matchesExpiryWindow(observedAt: string, next: string | null, upcoming: number) {
    if (!instant.safeParse(observedAt).success) return false;
    if (next === null) return upcoming === 0;
    if (!calendarDay.safeParse(next).success) return false;

    // Compare calendar days from the snapshot, never the terminal's clock.
    // The host excludes today. Tomorrow through day 30 are the near band.
    const date = time.formatToParts(new Date(observedAt));
    const dayPart = (type: 'year' | 'month' | 'day') => date.find(part => part.type === type)?.value;
    const localDay = [dayPart('year'), dayPart('month'), dayPart('day')].join('-');
    const days = (Date.parse(next) - Date.parse(localDay)) / 86_400_000;
    return Number.isInteger(days) && days > 0 && (days <= 30) === (upcoming > 0);
}

// The host owns availability. Never derive it from overlapping stock observations.
function verified(item: Item, observedAt: string): item is Item & { unit: string; sellable: number } {
    const { book, sellable, reserved, quarantine, blocked, expired, upcoming } = item;
    if (!within(book, Number.MAX_SAFE_INTEGER) || !within(sellable, book)) return false;

    // The overview excludes reservations, restricted stock and expired units from
    // sellable. Check each bound separately. These three groups may overlap.
    const excluded = book - sellable;
    if (!within(reserved, excluded) || !within(expired, excluded)) return false;
    // A balance has exactly one disposition. Expiry bands are disjoint as well.
    if (!within(quarantine, excluded) || !within(blocked, excluded - quarantine)) return false;
    if (!within(upcoming, book - expired) || (item.next !== null) !== (book > expired)) return false;

    // Reject unexplained shortfalls even when the state claims a confirmed
    // zero. Reservations and expired goods can overlap restricted stock.
    // Subtract remaining bounds to avoid overflowing a safe integer sum.
    const unrestrictedGap = excluded - quarantine - blocked;
    if (Math.max(0, unrestrictedGap - reserved) > expired) return false;
    if (!matchesExpiryWindow(observedAt, item.next, upcoming)) return false;
    const reasons = new Set(item.reasons);
    if (reasons.size !== item.reasons.length || reasons.has('RESERVED') !== (reserved > 0)
        || reasons.has('QUARANTINED') !== (quarantine > 0) || reasons.has('BLOCKED') !== (blocked > 0)
        || reasons.has('EXPIRY_DAY_OR_PAST') !== (expired > 0) || reasons.has('NEAR_EXPIRY') !== (upcoming > 0)) return false;

    return item.quality === 'confirmed' && !!item.unit?.trim() && !!item.sku.trim()
        && item.bookState === (book === 0 ? 'zero' : 'nonzero')
        && item.sellableState === (sellable === 0 ? 'zero' : 'nonzero')
        && item.reasons.every(code => observations.has(code));
}

export function ReplenishmentPreview({ item, observedAt, revalidate }: Props) {
    const [input, setInput] = useState('');
    const [pending, setPending] = useState(false);
    const [verifiedTarget, setVerifiedTarget] = useState<number | null>(null);
    const composing = useRef(false);
    const working = useRef(false);
    if (!verified(item, observedAt)) {
        return <p role="status">{item.quality === 'mismatch' ? '帳差待核對' :
            !item.unit?.trim() ? '庫存單位待確認' : '庫存資料待核對'}，暫時無法試算。請查看下方明細。</p>;
    }

    const raw = /^[0-9]{1,16}$/.test(input) ? Number(input) : NaN;
    const target = Number.isSafeInteger(raw) ? raw : null;
    const invalid = input !== '' && target === null;
    const gap = verifiedTarget === null ? null : Math.max(0, verifiedTarget - item.sellable);

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (composing.current || working.current || target === null) return;
        working.current = true;
        setPending(true);
        setVerifiedTarget(null);
        try {
            // Check activation and live product access without sending the target or SKU.
            if (await revalidate()) setVerifiedTarget(target);
        } finally {
            working.current = false;
            setPending(false);
        }
    }

    return <form className="iw-trial" autoComplete="off" noValidate onSubmit={submit}>
        <p className="iw-trial-source">{item.sku} · 台北 <time dateTime={observedAt}>{time.format(new Date(observedAt))}</time> 查詢</p>
        <div>查詢時可售 <strong>{quantity(item.sellable, item.unit)}</strong></div>
        <label htmlFor="iw-trial-target">本次目標可售量（{item.unit}）</label>
        <div className="iw-trial-entry">
            <input id="iw-trial-target" type="text" inputMode="numeric" autoComplete="off" required
                value={input} readOnly={pending} aria-invalid={invalid}
                aria-describedby={invalid ? 'iw-trial-error iw-trial-note' : 'iw-trial-note'}
                onChange={event => { setInput(event.target.value); setVerifiedTarget(null); }}
                onCompositionStart={() => { composing.current = true; setVerifiedTarget(null); }}
                onCompositionEnd={() => { composing.current = false; }}
                onKeyDown={event => {
                    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                        event.stopPropagation();
                        if (event.key === 'Enter') event.preventDefault();
                    }
                }}/>
            <button type="submit" disabled={target === null} aria-disabled={pending || target === null}>試算缺口</button>
        </div>
        {invalid && <p id="iw-trial-error" role="alert">
            {/^[0-9]+$/.test(input) ? '超出可精確試算的範圍，請核對位數。' : '請用半形數字輸入 0 或正整數。'}
        </p>}
        <p id="iw-trial-note">只供本次試算，不改門檻或下單。</p>
        <output htmlFor="iw-trial-target" aria-live="polite">
            {pending && '重新確認本店設定與權限…'}
            {gap !== null && <><strong>可售缺口 {quantity(gap, item.unit)}</strong>
                {gap === 0 ? '已達本次目標。' : '補貨前請核對批次。'}</>}
        </output>
        <div className="iw-trial-checks">
            <p><span>保留 {quantity(item.reserved, item.unit)}，</span><span>隔離 {quantity(item.quarantine, item.unit)}，</span>
                <span>封鎖 {quantity(item.blocked, item.unit)}。</span></p>
            <p><span>今日到期或已過期 {quantity(item.expired, item.unit)}，</span><span>30 天內到期 {quantity(item.upcoming, item.unit)}。</span></p>
            <p>效期與庫存狀態可能重疊，請勿重複扣減。</p>
        </div>
    </form>;
}
