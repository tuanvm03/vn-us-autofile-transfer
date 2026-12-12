import {
  FILE_STABILITY_POLL_MS,
  FILE_STABILITY_WINDOW_MS,
} from '@autofile/shared';
import chokidar, { type FSWatcher } from 'chokidar';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, readdir, stat } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';

export interface StableOutboxItem {
  targetPath: string;
  originalName: string;
  isDirectory: boolean;
  totalBytes: number;
  fileCount: number;
  signature: string;
}

export interface FolderStabilityWatcherOptions {
  watchDir: string;
  stabilityWindowMs?: number;
  pollIntervalMs?: number;
  onItemStabilized: (item: StableOutboxItem) => void | Promise<void>;
  onItemDetectedStabilizing?: (info: {
    targetPath: string;
    originalName: string;
  }) => void;
  onError?: (err: unknown) => void;
}

interface PathSnapshot {
  exists: boolean;
  isDirectory: boolean;
  fileCount: number;
  totalBytes: number;
  latestMtimeMs: number;
  hasLockedOrTempFile: boolean;
  signature: string;
}

interface PendingCandidate {
  targetPath: string;
  originalName: string;
  lastSignature: string | null;
  stableSinceMs: number | null;
  notifiedStabilizing: boolean;
}

const IGNORED_SYSTEM_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

function isTemporaryPartialFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.tmp') ||
    lower.endsWith('.part') ||
    lower.endsWith('.crdownload') ||
    lower.endsWith('.partial') ||
    lower.startsWith('~$')
  );
}

/**
 * Checks if Windows Explorer or another process currently holds an exclusive write lock on a file.
 * Opening with `O_RDWR` on Windows fails with `EBUSY` or `EPERM` when another handle is actively writing
 * without `FILE_SHARE_WRITE`. Handles read-only attribute files gracefully via `O_RDONLY`.
 */
export async function isFileWriteLocked(filePath: string, fileMode: number): Promise<boolean> {
  const isReadOnlyAttr = (fileMode & 0o200) === 0;
  const openFlags = isReadOnlyAttr ? fsConstants.O_RDONLY : fsConstants.O_RDWR;

  try {
    const handle = await open(filePath, openFlags);
    await handle.close();
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!isReadOnlyAttr && (code === 'EACCES' || code === 'EPERM')) {
      // Double-check if file was marked read-only via Windows ACL/attribute vs active write lock
      try {
        const currentStat = await stat(filePath);
        if ((currentStat.mode & 0o200) === 0) {
          const roHandle = await open(filePath, fsConstants.O_RDONLY);
          await roHandle.close();
          return false;
        }
      } catch {
        return true;
      }
    }
    return true;
  }
}

/**
 * Recursively snapshots a file or folder to verify size stability and absence of file write locks.
 */
export async function inspectTargetSnapshot(targetPath: string): Promise<PathSnapshot> {
  let rootStat;
  try {
    rootStat = await stat(targetPath);
  } catch {
    return {
      exists: false,
      isDirectory: false,
      fileCount: 0,
      totalBytes: 0,
      latestMtimeMs: 0,
      hasLockedOrTempFile: false,
      signature: '',
    };
  }

  if (rootStat.isFile()) {
    const name = basename(targetPath);
    if (isTemporaryPartialFile(name)) {
      return {
        exists: true,
        isDirectory: false,
        fileCount: 1,
        totalBytes: rootStat.size,
        latestMtimeMs: Math.trunc(rootStat.mtimeMs),
        hasLockedOrTempFile: true,
        signature: '',
      };
    }

    const locked = await isFileWriteLocked(targetPath, rootStat.mode);
    const mtime = Math.trunc(rootStat.mtimeMs);
    return {
      exists: true,
      isDirectory: false,
      fileCount: 1,
      totalBytes: rootStat.size,
      latestMtimeMs: mtime,
      hasLockedOrTempFile: locked,
      signature: `file:${rootStat.size}:${mtime}`,
    };
  }

  if (!rootStat.isDirectory()) {
    return {
      exists: false,
      isDirectory: false,
      fileCount: 0,
      totalBytes: 0,
      latestMtimeMs: 0,
      hasLockedOrTempFile: false,
      signature: '',
    };
  }

  let fileCount = 0;
  let totalBytes = 0;
  let latestMtimeMs = Math.trunc(rootStat.mtimeMs);
  let hasLockedOrTempFile = false;

  const walk = async (dirPath: string): Promise<void> => {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const lowerName = entry.name.toLowerCase();
      if (IGNORED_SYSTEM_NAMES.has(lowerName)) {
        continue;
      }
      if (isTemporaryPartialFile(entry.name)) {
        hasLockedOrTempFile = true;
        return;
      }

      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        if (hasLockedOrTempFile) return;
      } else if (entry.isFile()) {
        const fStat = await stat(fullPath);
        fileCount++;
        totalBytes += fStat.size;
        const mtime = Math.trunc(fStat.mtimeMs);
        if (mtime > latestMtimeMs) {
          latestMtimeMs = mtime;
        }
        if (await isFileWriteLocked(fullPath, fStat.mode)) {
          hasLockedOrTempFile = true;
          return;
        }
      }
    }
  };

  try {
    await walk(targetPath);
  } catch {
    hasLockedOrTempFile = true;
  }

  return {
    exists: true,
    isDirectory: true,
    fileCount,
    totalBytes,
    latestMtimeMs,
    hasLockedOrTempFile,
    signature: `dir:${fileCount}:${totalBytes}:${latestMtimeMs}`,
  };
}

/**
 * Watches a Windows Outbox folder (e.g. `C:\GuiHangMy\Outbox`) using Chokidar and enforces
 * 2-3 consecutive seconds of zero byte growth and zero Windows write locks before triggering packaging.
 */
export class FolderStabilityWatcher {
  private readonly watchDir: string;
  private readonly stabilityWindowMs: number;
  private readonly pollIntervalMs: number;
  private readonly onItemStabilized: FolderStabilityWatcherOptions['onItemStabilized'];
  private readonly onItemDetectedStabilizing?: FolderStabilityWatcherOptions['onItemDetectedStabilizing'];
  private readonly onError?: FolderStabilityWatcherOptions['onError'];

  private watcher: FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private readonly pending = new Map<string, PendingCandidate>();
  private readonly activeProcessing = new Set<string>();

  constructor(options: FolderStabilityWatcherOptions) {
    this.watchDir = resolve(options.watchDir);
    this.stabilityWindowMs = options.stabilityWindowMs ?? FILE_STABILITY_WINDOW_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? FILE_STABILITY_POLL_MS;
    this.onItemStabilized = options.onItemStabilized;
    this.onItemDetectedStabilizing = options.onItemDetectedStabilizing;
    this.onError = options.onError;
  }

  async start(): Promise<void> {
    if (this.watcher) {
      return;
    }

    await mkdir(this.watchDir, { recursive: true });

    this.watcher = chokidar.watch(this.watchDir, {
      ignoreInitial: false,
      persistent: true,
      alwaysStat: false,
    });

    const onFsEvent = (changedPath: string) => {
      this.registerTouch(changedPath);
    };

    this.watcher.on('add', onFsEvent);
    this.watcher.on('change', onFsEvent);
    this.watcher.on('addDir', onFsEvent);
    this.watcher.on('error', (err) => {
      this.onError?.(err);
    });

    this.pollTimer = setInterval(() => {
      void this.evaluatePendingCandidates();
    }, this.pollIntervalMs);
  }

  async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    this.pending.clear();
  }

  private registerTouch(changedPath: string): void {
    const resolved = resolve(changedPath);
    if (resolved === this.watchDir) {
      return;
    }

    const rel = relative(this.watchDir, resolved);
    if (!rel || rel.startsWith('..')) {
      return;
    }

    const topSegment = rel.split(sep)[0]!;
    if (
      !topSegment ||
      IGNORED_SYSTEM_NAMES.has(topSegment.toLowerCase()) ||
      isTemporaryPartialFile(topSegment)
    ) {
      return;
    }

    const topLevelPath = join(this.watchDir, topSegment);
    if (this.activeProcessing.has(topLevelPath)) {
      return;
    }

    const existing = this.pending.get(topLevelPath);
    if (existing) {
      // Reset stability clock whenever a nested file inside the folder changes
      existing.stableSinceMs = null;
    } else {
      this.pending.set(topLevelPath, {
        targetPath: topLevelPath,
        originalName: topSegment,
        lastSignature: null,
        stableSinceMs: null,
        notifiedStabilizing: false,
      });
    }
  }

  private async evaluatePendingCandidates(): Promise<void> {
    if (this.isPolling || this.pending.size === 0) {
      return;
    }
    this.isPolling = true;

    try {
      const candidates = [...this.pending.values()];
      for (const candidate of candidates) {
        const snap = await inspectTargetSnapshot(candidate.targetPath);

        if (!snap.exists) {
          this.pending.delete(candidate.targetPath);
          continue;
        }

        // Empty folders or 0-byte files still being initialized are not ready
        if (snap.fileCount === 0 || snap.totalBytes <= 0 || snap.hasLockedOrTempFile) {
          candidate.lastSignature = null;
          candidate.stableSinceMs = null;
          continue;
        }

        if (!candidate.notifiedStabilizing) {
          candidate.notifiedStabilizing = true;
          this.onItemDetectedStabilizing?.({
            targetPath: candidate.targetPath,
            originalName: candidate.originalName,
          });
        }

        const nowMs = Date.now();
        if (candidate.lastSignature !== snap.signature) {
          candidate.lastSignature = snap.signature;
          candidate.stableSinceMs = nowMs;
          continue;
        }

        if (
          candidate.stableSinceMs !== null &&
          nowMs - candidate.stableSinceMs >= this.stabilityWindowMs
        ) {
          this.pending.delete(candidate.targetPath);
          this.activeProcessing.add(candidate.targetPath);

          try {
            await this.onItemStabilized({
              targetPath: candidate.targetPath,
              originalName: candidate.originalName,
              isDirectory: snap.isDirectory,
              totalBytes: snap.totalBytes,
              fileCount: snap.fileCount,
              signature: snap.signature,
            });
          } catch (err) {
            this.onError?.(err);
          } finally {
            this.activeProcessing.delete(candidate.targetPath);
          }
        }
      }
    } finally {
      this.isPolling = false;
    }
  }
}
