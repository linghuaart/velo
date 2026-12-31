import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { ThumbnailResult } from '../types/velo';

const DEFAULT_THUMBNAIL_SIZE = 240;
const FIRST_BATCH_SIZE = 5;
const BATCH_SIZE = 16;
const MAX_CACHE_ENTRIES = 600;
const MAX_BACKEND_THUMBNAIL_SIZE = 320;

type CacheEntry = { status: 'ok'; dataUrl: string } | { status: 'empty' };

// Module-level bounded LRU cache keyed by `${size}:${path}` so switching
// across Grid / List / Clusters / Visual Map reuses decoded thumbnails instantly.
const thumbnailCache = new Map<string, CacheEntry>();
const inFlightKeys = new Set<string>();
const pendingBySize = new Map<number, Set<string>>();
const listeners = new Set<() => void>();
let flushScheduled = false;

function normalizeSize(size: number | undefined): number {
  if (size == null || !Number.isFinite(size) || size <= 0) {
    return DEFAULT_THUMBNAIL_SIZE;
  }
  return Math.round(Math.min(MAX_BACKEND_THUMBNAIL_SIZE, Math.max(64, size)));
}

function makeCacheKey(path: string, size: number): string {
  return `${size}:${path}`;
}

function readFromCache(key: string): CacheEntry | undefined {
  const entry = thumbnailCache.get(key);
  if (!entry) return undefined;
  // Refresh insertion order to preserve LRU semantics.
  thumbnailCache.delete(key);
  thumbnailCache.set(key, entry);
  return entry;
}

function writeBatchToCache(entries: readonly (readonly [string, CacheEntry])[]): void {
  for (const [key, entry] of entries) {
    thumbnailCache.delete(key);
    thumbnailCache.set(key, entry);
  }
  while (thumbnailCache.size > MAX_CACHE_ENTRIES) {
    const oldest = thumbnailCache.keys().next().value;
    if (oldest === undefined) break;
    thumbnailCache.delete(oldest);
  }
}

function notifyListeners(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Never let a single subscriber interrupt other consumers.
    }
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function fetchBatchForSize(size: number, batch: string[]): Promise<void> {
  const entries: Array<[string, CacheEntry]> = [];
  try {
    const results = await invoke<ThumbnailResult[]>('get_thumbnails_batch', {
      paths: batch,
      size,
    });
    const seen = new Set<string>();
    if (Array.isArray(results)) {
      for (const item of results) {
        if (!item || typeof item.path !== 'string') continue;
        seen.add(item.path);
        const key = makeCacheKey(item.path, size);
        entries.push([
          key,
          typeof item.dataUrl === 'string' && item.dataUrl.length > 0
            ? { status: 'ok', dataUrl: item.dataUrl }
            : { status: 'empty' },
        ]);
      }
    }
    for (const path of batch) {
      if (!seen.has(path)) {
        entries.push([makeCacheKey(path, size), { status: 'empty' }]);
      }
    }
  } catch {
    // Non-Tauri environments / IPC failures degrade cleanly to empty thumbnails.
    for (const path of batch) {
      entries.push([makeCacheKey(path, size), { status: 'empty' }]);
    }
  } finally {
    for (const path of batch) {
      inFlightKeys.delete(makeCacheKey(path, size));
    }
    if (entries.length > 0) {
      writeBatchToCache(entries);
      notifyListeners();
    }
  }
}

function flushPendingQueue(): void {
  flushScheduled = false;
  if (pendingBySize.size === 0) return;

  const jobs: Array<{ size: number; batch: string[] }> = [];
  for (const [size, pathSet] of pendingBySize.entries()) {
    const uniquePaths = Array.from(pathSet);
    if (uniquePaths.length === 0) continue;
    // Prioritize the first visible row/fold in a small fast batch so above-the-fold cards paint immediately.
    jobs.push({ size, batch: uniquePaths.slice(0, FIRST_BATCH_SIZE) });
    for (let i = FIRST_BATCH_SIZE; i < uniquePaths.length; i += BATCH_SIZE) {
      jobs.push({ size, batch: uniquePaths.slice(i, i + BATCH_SIZE) });
    }
  }
  pendingBySize.clear();

  // Dispatch the priority batch first, then drain remaining chunks sequentially to avoid starving the first paint.
  void (async () => {
    for (const job of jobs) {
      await fetchBatchForSize(job.size, job.batch);
    }
  })();
}

function enqueuePaths(paths: readonly string[], size: number): void {
  let enqueuedAny = false;
  let sizeSet = pendingBySize.get(size);

  for (const rawPath of paths) {
    const path = rawPath.trim();
    if (!path) continue;
    const key = makeCacheKey(path, size);
    if (thumbnailCache.has(key) || inFlightKeys.has(key)) continue;
    if (!sizeSet) {
      sizeSet = new Set<string>();
      pendingBySize.set(size, sizeSet);
    }
    if (!sizeSet.has(path)) {
      inFlightKeys.add(key);
      sizeSet.add(path);
      enqueuedAny = true;
    }
  }

  if (enqueuedAny && !flushScheduled) {
    flushScheduled = true;
    queueMicrotask(flushPendingQueue);
  }
}

function findAnyCachedByPath(path: string): string | null {
  const suffix = `:${path}`;
  for (const [k, entry] of thumbnailCache.entries()) {
    if (k.endsWith(suffix) && entry.status === 'ok') {
      return entry.dataUrl;
    }
  }
  return null;
}

function collectCachedThumbnails(
  paths: readonly string[],
  size: number,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const path of paths) {
    if (!path) continue;
    const entry = readFromCache(makeCacheKey(path, size));
    if (entry && entry.status === 'ok') {
      result[path] = entry.dataUrl;
    } else if (!entry) {
      const fallback = findAnyCachedByPath(path);
      if (fallback) {
        result[path] = fallback;
      }
    }
  }
  return result;
}

/**
 * Clears the shared thumbnail LRU cache (primarily useful in unit tests).
 */
export function clearAiThumbnailCache(): void {
  thumbnailCache.clear();
  inFlightKeys.clear();
  pendingBySize.clear();
  flushScheduled = false;
}

/**
 * Batch-loads native macOS thumbnails via Velo's `get_thumbnails_batch` Tauri IPC
 * with bounded LRU caching (600 entries) and in-flight request deduplication.
 * Never relies on `convertFileSrc` / `assetProtocol`.
 */
export function useAiThumbnails(
  paths: readonly string[],
  size: number = DEFAULT_THUMBNAIL_SIZE,
): Record<string, string> {
  const normalizedSize = normalizeSize(size);
  const pathsKey = useMemo(() => {
    const unique = new Set<string>();
    for (const p of paths) {
      if (p && p.trim()) unique.add(p);
    }
    return Array.from(unique).join('\u0000');
  }, [paths]);

  const stablePaths = useMemo(
    () => (pathsKey ? pathsKey.split('\u0000') : []),
    [pathsKey],
  );

  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (stablePaths.length === 0) return;

    const unsubscribe = subscribe(() => {
      setVersion((prev) => prev + 1);
    });

    enqueuePaths(stablePaths, normalizedSize);

    return unsubscribe;
  }, [stablePaths, normalizedSize]);

  return useMemo(
    () => collectCachedThumbnails(stablePaths, normalizedSize),
    // `version` intentionally invalidates the snapshot when new thumbnails land in the LRU cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stablePaths, normalizedSize, version],
  );
}

/**
 * Convenience hook for loading a single high-res thumbnail via the shared LRU cache.
 */
export function useAiSingleThumbnail(
  path: string | null | undefined,
  size: number = 512,
): string | null {
  const paths = useMemo(() => (path ? [path] : []), [path]);
  const map = useAiThumbnails(paths, size);
  return path ? map[path] ?? null : null;
}
