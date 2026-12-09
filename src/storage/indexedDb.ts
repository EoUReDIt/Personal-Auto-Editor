import type { DryRunJobRecord, PresetConfig } from '../types/cutbench';
import { DEFAULT_PRESETS } from '../config/presets';

const DB_NAME = 'cutbench_studio_db';
const DB_VERSION = 1;
const STORE_JOBS = 'jobs';
const STORE_PRESETS = 'presets';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable in this browser context.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_JOBS)) {
        const jobStore = db.createObjectStore(STORE_JOBS, { keyPath: 'id' });
        jobStore.createIndex('created_at', 'created_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_PRESETS)) {
        db.createObjectStore(STORE_PRESETS, { keyPath: 'name' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB.'));
  });
}

export async function listStoredJobs(): Promise<DryRunJobRecord[]> {
  try {
    const db = await openDb();
    return await new Promise<DryRunJobRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_JOBS, 'readonly');
      const req = tx.objectStore(STORE_JOBS).getAll();
      req.onsuccess = () => {
        const records = (req.result as DryRunJobRecord[]) ?? [];
        records.sort((a, b) => b.created_at.localeCompare(a.created_at));
        resolve(records);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function saveStoredJob(job: DryRunJobRecord): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_JOBS, 'readwrite');
      tx.objectStore(STORE_JOBS).put(job);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Graceful no-op in restricted browsing contexts
  }
}

export async function deleteStoredJob(jobId: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_JOBS, 'readwrite');
      tx.objectStore(STORE_JOBS).delete(jobId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // No-op
  }
}

export async function clearStoredJobs(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_JOBS, 'readwrite');
      tx.objectStore(STORE_JOBS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // No-op
  }
}

export async function loadStoredPresets(): Promise<PresetConfig[]> {
  try {
    const db = await openDb();
    const existing = await new Promise<PresetConfig[]>((resolve, reject) => {
      const tx = db.transaction(STORE_PRESETS, 'readonly');
      const req = tx.objectStore(STORE_PRESETS).getAll();
      req.onsuccess = () => resolve((req.result as PresetConfig[]) ?? []);
      req.onerror = () => reject(req.error);
    });
    if (existing.length > 0) {
      return existing;
    }
    for (const preset of DEFAULT_PRESETS) {
      await saveStoredPreset(preset);
    }
    return DEFAULT_PRESETS;
  } catch {
    return DEFAULT_PRESETS;
  }
}

export async function saveStoredPreset(preset: PresetConfig): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_PRESETS, 'readwrite');
      tx.objectStore(STORE_PRESETS).put(preset);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // No-op
  }
}
