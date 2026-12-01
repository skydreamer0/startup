const databaseName = 'pos-offline';
const storeName = 'pending_transactions';

/** Legacy records carry no authenticated tenant or operator. Expose only whether review is needed. */
export function hasLegacyPendingCheckout(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(databaseName, 1);
    let absent = false;

    open.onupgradeneeded = event => {
      // Opening a nonexistent database starts an upgrade. Abort it so a
      // status read on a clean terminal leaves no database behind.
      absent = event.oldVersion === 0;
      open.transaction!.abort();
    };
    open.onerror = () => {
      if (absent && open.error?.name === 'AbortError') resolve(false);
      else reject(open.error);
    };
    open.onsuccess = () => {
      const db = open.result;
      let needsReview = false;
      try {
        const transaction = db.transaction(storeName, 'readonly');
        transaction.onabort = () => { db.close(); reject(transaction.error ?? new Error('Local records unavailable')); };
        transaction.oncomplete = () => { db.close(); resolve(needsReview); };
        const read = transaction.objectStore(storeName).openCursor();
        read.onsuccess = () => {
          const cursor = read.result;
          if (!cursor) return;
          if (cursor.value?.synced === true) cursor.continue();
          else needsReview = true;
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}
