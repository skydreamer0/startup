import { setTimeout as delay } from 'node:timers/promises';

// attempt must acquire a fresh transaction; a rejected attempt must finish rollback.
export async function runCommandTransaction<T>(
  attempt: () => Promise<T>,
  isConfirmedAbort: (error: unknown) => boolean,
): Promise<T> {
  for (let number = 1; ; number++) {
    try {
      return await attempt();
    } catch (error) {
      if (number >= 3 || !isConfirmedAbort(error)) throw error;
      await delay(10 * number);
    }
  }
}
