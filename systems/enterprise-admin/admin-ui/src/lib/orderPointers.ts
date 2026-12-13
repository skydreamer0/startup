import { orderPointer, samePointer, type OrderPointer } from '../../../packages/contracts/src/v2/general-order-recovery';
export { orderPointer, samePointer, type OrderPointer };

// IndexedDB add() arbitrates simultaneous tabs. The pointer outlives a refresh
// and an account change. Never store the form, contact, shipping or product data.
const table = 'pending';
function openStore(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        let blocked = false;
        const req = indexedDB.open('pharmacy-general-orders-v2', 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(table); };
        req.onsuccess = () => { if (blocked) req.result.close(); else resolve(req.result); };
        req.onerror = () => reject(req.error);
        req.onblocked = () => { blocked = true; reject(new Error('原單紀錄暫時無法開啟')); };
    });
}

type Operation = { kind: 'read'; actorId: string } | { kind: 'reserve' | 'finish' | 'retry' | 'rejectFirst'; pointer: OrderPointer };
async function access(op: Operation): Promise<OrderPointer | null> {
    const actorId = op.kind === 'read' ? op.actorId : op.pointer.scope.actorId;
    const db = await openStore();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(table, op.kind === 'read' ? 'readonly' : 'readwrite');
            const store = tx.objectStore(table);
            let value: OrderPointer | null = null;
            tx.onabort = () => reject(new Error('無法更新原單紀錄。請確認同帳號的其他分頁。'));
            tx.oncomplete = () => resolve(value);
            if (op.kind === 'reserve') {
                value = orderPointer.parse(op.pointer);
                store.add(value, actorId);
                return;
            }
            const req = store.get(actorId);
            req.onsuccess = () => {
                try {
                    value = req.result === undefined ? null : orderPointer.parse(req.result);
                    if (value && value.scope.actorId !== actorId) throw new Error();
                    if (op.kind !== 'read') {
                        if (!value || !samePointer(value, op.pointer)) throw new Error();
                        if (op.kind === 'retry') {
                            // Persist before a second tab can POST. A rejection
                            // of the first attempt cannot settle a later one.
                            value = { ...value, replayStarted: true };
                            store.put(value, actorId);
                        } else if (op.kind !== 'rejectFirst' || !value.replayStarted) {
                            store.delete(actorId);
                            value = null;
                        }
                    }
                } catch { tx.abort(); }
            };
        });
    } finally { db.close(); }
}

export const orderPointers = {
    read: (actorId: string) => access({ kind: 'read', actorId }),
    reserve: (pointer: OrderPointer) => access({ kind: 'reserve', pointer: orderPointer.parse(pointer) }),
    retry: (pointer: OrderPointer) => access({ kind: 'retry', pointer: orderPointer.parse(pointer) }),
    rejectFirst: (pointer: OrderPointer) => access({ kind: 'rejectFirst', pointer: orderPointer.parse(pointer) }),
    finish: (pointer: OrderPointer) => access({ kind: 'finish', pointer: orderPointer.parse(pointer) }),
};
