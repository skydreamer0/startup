// Axios also resolves a 202 and a 204. Only the documented response can
// confirm a completed write, an empty result or a particular receipt.
export function confirmed<T extends { status: number; data: unknown }>(response: T, expected = 200): T {
    if (response.status !== expected) throw new Error('操作結果未確認，請先查回原紀錄');
    if (response.data && typeof response.data === 'object' && Reflect.get(response.data, 'error') != null) {
        throw new Error('成功與錯誤狀態矛盾，請先查回原紀錄');
    }
    return response;
}

// Stock readers predate version markers. Explicit foreign versions at either
// level must never be projected into the installed reader as an older reply.
export function confirmedRead<T extends { status: number; data: unknown }>(response: T, version: 1 | 2): T {
    const { data } = confirmed(response);
    for (const value of [data, (data as { data?: unknown } | null)?.data]) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Reflect.get(value, 'error') != null
            || ['version', 'schemaVersion', 'payloadVersion', 'resultVersion'].some(key =>
                Reflect.has(value, key) && Reflect.get(value, key) !== version)) {
            throw new Error('庫存回應版本不相容');
        }
    }
    return response;
}

// Existing admin token refresh may retry reads. Never allow it to submit
// another unkeyed write, even if the first reply was lost.
export const once = { _retry: true, timeout: 15000 } as const;
