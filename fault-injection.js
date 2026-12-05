// Simulates "IndexedDB writes fail, reads still work" for the Firestore
// databases (names start with "firestore/"), which is what a browser does
// once the origin is over its storage quota.
//
// When enabled, every new *readwrite* transaction on a Firestore database
// throws a QuotaExceededError DOMException. Read-only transactions are
// untouched. The SDK wraps this exactly like a quota abort at commit time:
// SimpleDbTransaction.open() turns it into an IndexedDbTransactionError,
// SimpleDb.runTransaction() retries it and finally rejects with it, and
// RemoteStore treats it as OfflineCause.IndexedDbFailed.
//
// Nothing in the Firestore SDK itself is patched.
let failWrites = false;

const originalTransaction = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
  if (failWrites && mode === 'readwrite' && this.name.startsWith('firestore/')) {
    throw new DOMException(
      'Simulated: the origin is over its storage quota',
      'QuotaExceededError'
    );
  }
  return originalTransaction.call(this, storeNames, mode, options);
};

export function setFailIndexedDbWrites(value) {
  failWrites = value;
}
window.setFailIndexedDbWrites = setFailIndexedDbWrites;
