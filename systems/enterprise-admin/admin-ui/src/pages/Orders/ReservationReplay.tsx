import { useId, useLayoutEffect, useRef, useState } from 'react';
import { denied, readReservationReplay, type Line, type ReservationReplayResult } from '../../api/reservations';
import type { Reader } from './useReservationRead';

type Quantities = { stored: string; rebuilt: string; difference: string };
function Comparison({ values, unit }: { values: Quantities; unit: string }) {
    return <dl className="rv-numbers">
        <div><dt>帳上保留</dt><dd>{values.stored} {unit}</dd></div>
        <div><dt>依紀錄重算</dt><dd>{values.rebuilt} {unit}</dd></div>
        <div><dt>差額</dt><dd>{values.difference} {unit}</dd></div>
    </dl>;
}

function Observation({ value, unit }: { value: ReservationReplayResult; unit: string }) {
    if (value.kind === 'empty') return <p role="alert" className="rv-warning">
        沒有可核對的保留紀錄，無法判定。請重新整理清單後再查。
    </p>;
    return <>
        {value.matches ? <p className="rv-success" role="status">各筆保留量與操作軌跡相符。</p> :
            <div className="rv-warning" role="alert">
                {value.issues.length > 0 && <p>有 {value.issues.length} 筆需要人工核對，請交由庫管人員查明。</p>}
                {value.outdated && <p>重算數量少於這筆預訂的餘量。請重新整理清單，確認最新明細。</p>}
            </div>}
        <h3>本店同商品合計 · {value.count} 筆餘額</h3>
        <Comparison values={value} unit={unit} />
        <p className="rv-muted">差額為帳上保留減去重算數量。結果只反映本次查詢。</p>
        {value.issues.length > 0 && <ol className="rv-history" aria-label="待核對的保留餘額">
            {value.issues.map(row => <li key={row.number}>
                <strong>第 {row.number} 筆 · {row.batch} · {row.location}</strong>
                {row.difference !== '0' && <p className="rv-due">保留量有差異</p>}
                {!row.trailMatches && <p className="rv-due">操作軌跡不符</p>}
                {row.negative && <p className="rv-due">保留量出現負數</p>}
                <Comparison values={row} unit={unit} />
            </li>)}
        </ol>}
    </>;
}

type State = 'idle' | 'busy' | 'expired' | 'failed' | ReservationReplayResult;

// A click starts one private read. No query cache, focus/reconnect refetch,
// automatic correction or link to the pending reservation command.
export default function ReservationReplay({ reader, line }: { reader: Reader; line: Line }) {
    const id = useId();
    const flight = useRef<AbortController | null>(null);
    const [state, set] = useState<State>('idle');
    useLayoutEffect(() => {
        const cancel = () => {
            flight.current?.abort();
            flight.current = null;
        };
        const expire = () => {
            cancel();
            set(previous => previous === 'idle' ? previous : 'expired');
        };
        const hide = () => { if (document.hidden) expire(); };
        window.addEventListener('pagehide', expire);
        document.addEventListener('visibilitychange', hide);
        return () => {
            cancel();
            window.removeEventListener('pagehide', expire);
            document.removeEventListener('visibilitychange', hide);
        };
    }, []);

    async function check() {
        if (flight.current) return;
        if (!reader.current() || reader.scope.actorId !== reader.actor) { reader.deny(); return; }
        const controller = new AbortController();
        flight.current = controller;
        set('busy');
        try {
            const result = await readReservationReplay(reader.scope, line, controller.signal);
            if (controller.signal.aborted) return;
            if (!reader.current()) reader.deny();
            else set(result);
        } catch (error) {
            if (controller.signal.aborted) return;
            if (denied(error) || !reader.current()) reader.deny();
            else set('failed');
        } finally {
            if (flight.current === controller) flight.current = null;
        }
    }

    return <section className="rv-group rv-replay" aria-label="商品保留量核對">
        <div className="rv-tools">
            <button type="button" aria-disabled={state === 'busy'} aria-describedby={id + '-hint'} aria-controls={id}
                onClick={() => void check()}>核對保留量</button>
        </div>
        <p className="rv-muted" id={id + '-hint'}>查閱本店同商品所有批次與庫位的保留紀錄，包含其他預訂。不會調整庫存。若送出結果未確認，仍須查回原命令。</p>
        <div id={id}>
            {state === 'busy' && <p role="status">正在核對保留量…</p>}
            {state === 'expired' && <p role="status">原核對結果已失效，請再次核對保留量。</p>}
            {state === 'failed' && <p role="alert" className="rv-warning">
                無法核對保留量。請確認連線、商品與庫位，再重新查詢。
            </p>}
            {typeof state === 'object' && <Observation value={state} unit={line.unit} />}
        </div>
    </section>;
}
