import '../fs-access.d.ts';

const IDB_NAME = 'AutoFileUsReceiverDB';
const IDB_VERSION = 1;
const STORE_NAME = 'directory_handles';
const TARGET_DIR_KEY = 'primary_us_shop_directory';

export type DirectoryAccessStatus =
  | 'UNSUPPORTED_BROWSER'
  | 'NOT_SELECTED'
  | 'NEEDS_USER_GESTURE_RESTORE'
  | 'GRANTED';

function openReceiverIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

export function isFileSystemAccessSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export async function loadSavedDirectoryHandle(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof indexedDB === 'undefined') {
    return null;
  }
  const db = await openReceiverIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(TARGET_DIR_KEY);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as FileSystemDirectoryHandle | undefined) ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

export async function saveDirectoryHandle(
  handle: FileSystemDirectoryHandle,
): Promise<void> {
  const db = await openReceiverIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(handle, TARGET_DIR_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function clearSavedDirectoryHandle(): Promise<void> {
  const db = await openReceiverIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(TARGET_DIR_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

export async function queryHandleWriteAccess(
  handle: FileSystemDirectoryHandle | null,
): Promise<DirectoryAccessStatus> {
  if (!isFileSystemAccessSupported()) {
    return 'UNSUPPORTED_BROWSER';
  }
  if (!handle) {
    return 'NOT_SELECTED';
  }
  if (typeof handle.queryPermission !== 'function') {
    return 'GRANTED';
  }
  const perm = await handle.queryPermission({ mode: 'readwrite' });
  return perm === 'granted' ? 'GRANTED' : 'NEEDS_USER_GESTURE_RESTORE';
}

/**
 * First-time folder selection at start of shift (e.g. selecting `D:\Shop`).
 * Must be invoked inside a user click event handler.
 */
export async function pickAndPersistTargetDirectory(): Promise<FileSystemDirectoryHandle> {
  if (!window.showDirectoryPicker) {
    throw new Error(
      'Trình duyệt hiện tại không hỗ trợ File System Access API. Vui lòng mở bằng Google Chrome hoặc Microsoft Edge trên Windows.',
    );
  }

  const handle = await window.showDirectoryPicker({
    id: 'autofile-us-shop-target',
    mode: 'readwrite',
  });

  await saveDirectoryHandle(handle);
  return handle;
}

/**
 * 1-Click permission restoration after Chrome is completely closed and reopened.
 * Satisfies W3C File System Access user-gesture security requirement without re-browsing folders.
 */
export async function restoreSavedDirectoryWritePermission(
  handle: FileSystemDirectoryHandle,
): Promise<boolean> {
  if (typeof handle.requestPermission !== 'function') {
    return true;
  }
  const state = await handle.requestPermission({ mode: 'readwrite' });
  return state === 'granted';
}
