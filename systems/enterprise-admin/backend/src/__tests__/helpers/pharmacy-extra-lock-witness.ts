export type LockTable = 'shifts' | 'daily_settlements';
export type LockActivity = { pid: number; query: string; blockers: number[] };

// Private synthetic database only. pg_blocking_pids includes soft queue blockers:
// the second waiter can be behind the first rather than the original row holder.
export function countFixtureRowWaiters(table: LockTable, holderPid: number, activity: readonly LockActivity[]) {
  const byPid = new Map(activity.map(row => [row.pid, row]));
  const targets = table === 'shifts'
    ? (sql: string) => sql === 'SELECT id FROM shifts WHERE tenant_id=$1 AND store_id=$2 AND id=$3 FOR UPDATE'
    : (sql: string) => sql.startsWith('UPDATE "public"."daily_settlements" SET "confirmed_at" = ');
  function reachesHolder(pid: number) {
    const visited = new Set<number>([pid]);
    const pending = [...(byPid.get(pid)?.blockers ?? [])];
    while (pending.length) {
      const current = pending.pop()!;
      if (current === holderPid) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      pending.push(...(byPid.get(current)?.blockers ?? []));
    }
    return false;
  }
  return [...byPid.values()].filter(row =>
    row.pid !== holderPid && targets(row.query.trim().replace(/\s+/g, ' ')) && reachesHolder(row.pid)
  ).length;
}
