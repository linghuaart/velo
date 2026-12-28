import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { SearchResultItem } from '../types/search';
import type { ThumbnailResult } from '../types/velo';
import { splitPath } from '../utils/path';
import { startNativeFileDrag } from '../utils/drag';
import { hasModifierKey } from '../utils/keyboard';
import { formatBytes } from '../utils/veloQueryFilters';

const PAGE_SIZE = 120;
const BATCH_SIZE = 32;
const MAX_CACHE_ENTRIES = 800;

type ThumbnailCacheEntry = { status: 'ok'; dataUrl: string } | { status: 'empty' };

export type ThumbnailGridProps = {
  items: readonly SearchResultItem[];
  dataVersion?: number;
  selectedIndices: ReadonlySet<number>;
  activeIndex?: number | null;
  selectedPathsForDrag?: readonly string[];
  onSelect: (
    rowIndex: number,
    options: { isShift: boolean; isMeta: boolean; isCtrl: boolean },
  ) => void;
  onOpen: (path: string) => void;
  onContextMenu?: (event: ReactMouseEvent<HTMLDivElement>, path: string, rowIndex: number) => void;
  emptyTitle?: string;
  emptyDescription?: string;
};

function middleEllipsis(name: string, maxChars = 24): string {
  if (name.length <= maxChars) return name;
  const dotIndex = name.lastIndexOf('.');
  const hasExt = dotIndex > 0 && name.length - dotIndex <= 8;
  if (hasExt) {
    const ext = name.slice(dotIndex);
    const stem = name.slice(0, dotIndex);
    const budget = Math.max(6, maxChars - ext.length - 1);
    const head = Math.ceil(budget * 0.65);
    const tail = Math.max(2, budget - head);
    return `${stem.slice(0, head)}…${stem.slice(-tail)}${ext}`;
  }
  const head = Math.ceil((maxChars - 1) * 0.55);
  const tail = maxChars - 1 - head;
  return `${name.slice(0, head)}…${name.slice(-tail)}`;
}

function getExtensionBadge(path: string, isDir: boolean): string {
  if (isDir) return 'DIR';
  const { name } = splitPath(path);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'FILE';
  return name.slice(dot + 1, dot + 6).toUpperCase();
}

function renderCardFallbackIcon(isDir: boolean): React.JSX.Element {
  if (isDir) {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.2h7.5A2.5 2.5 0 0 1 21 8.7v8.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6.5 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5.5 20V5a1.5 1.5 0 0 1 1-1.5z" />
      <path d="M14 3.5v4h4" />
    </svg>
  );
}

export function ThumbnailGrid({
  items,
  dataVersion,
  selectedIndices,
  activeIndex = null,
  selectedPathsForDrag = [],
  onSelect,
  onOpen,
  onContextMenu,
  emptyTitle = '没有匹配的文件',
  emptyDescription = '尝试调整筛选条件或切换搜索目录。',
}: ThumbnailGridProps): React.JSX.Element {
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [thumbCache, setThumbCache] = useState<Map<string, ThumbnailCacheEntry>>(() => new Map());
  const [retryTick, setRetryTick] = useState(0);
  const thumbCacheRef = useRef<Map<string, ThumbnailCacheEntry>>(thumbCache);
  const inFlightRef = useRef<Set<string>>(new Set());
  const queueEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<(HTMLDivElement | null)[]>([]);
  const prevDataVersionRef = useRef<number | undefined>(dataVersion);
  const pendingSelectRef = useRef<{
    rowIndex: number;
    options: { isShift: boolean; isMeta: boolean; isCtrl: boolean };
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueEpochRef.current += 1;
      inFlightRef.current.clear();
    };
  }, []);

  // Reset pagination, scroll position, and thumbnail cache ONLY when dataVersion changes
  // (never when items.length grows from "Load More").
  useEffect(() => {
    if (dataVersion === undefined) return;
    if (prevDataVersionRef.current === dataVersion) return;
    prevDataVersionRef.current = dataVersion;
    queueEpochRef.current += 1;
    inFlightRef.current.clear();
    const empty = new Map<string, ThumbnailCacheEntry>();
    thumbCacheRef.current = empty;
    setThumbCache(empty);
    setVisibleCount(PAGE_SIZE);
    cardRefs.current = [];
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [dataVersion]);

  const lastScrolledActiveRef = useRef<{ version: number | undefined; index: number } | null>(null);

  // Ensure keyboard-navigated activeIndex is rendered and scrolled into view ONLY when
  // activeIndex (or dataVersion) actually changes — never pull viewport back on Load More.
  useEffect(() => {
    if (activeIndex == null || activeIndex < 0) {
      lastScrolledActiveRef.current = null;
      return;
    }
    const alreadyScrolled =
      lastScrolledActiveRef.current?.version === dataVersion &&
      lastScrolledActiveRef.current?.index === activeIndex;
    if (alreadyScrolled) {
      return;
    }
    if (activeIndex >= visibleCount && activeIndex < items.length) {
      setVisibleCount(Math.min(Math.ceil((activeIndex + 1) / PAGE_SIZE) * PAGE_SIZE, items.length));
      return;
    }
    const cardEl = cardRefs.current[activeIndex];
    if (cardEl && typeof cardEl.scrollIntoView === 'function') {
      cardEl.scrollIntoView({ block: 'nearest' });
      lastScrolledActiveRef.current = { version: dataVersion, index: activeIndex };
    }
  }, [activeIndex, dataVersion, items.length, visibleCount]);

  const visibleItems = useMemo(() => items.slice(0, visibleCount), [items, visibleCount]);
  const hasMore = visibleCount < items.length;

  const loadMore = useCallback(() => {
    setVisibleCount((prev) => Math.min(prev + PAGE_SIZE, items.length));
  }, [items.length]);

  useEffect(() => {
    if (!hasMore || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMore();
        }
      },
      { root, rootMargin: '240px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadMore]);

  // Fetch thumbnails in small batches for currently visible items with bounded LRU/FIFO cache
  // and monotonic epoch cancellation so cancelled/skipped paths never deadlock.
  useEffect(() => {
    const missing: string[] = [];
    let skippedInFlight = false;
    for (const item of visibleItems) {
      if (!item.path) continue;
      if (item.metadata?.type === 1) continue; // skip directories
      if (thumbCacheRef.current.has(item.path)) continue;
      if (inFlightRef.current.has(item.path)) {
        skippedInFlight = true;
        continue;
      }
      missing.push(item.path);
    }

    if (missing.length === 0) return;

    const epoch = queueEpochRef.current + 1;
    queueEpochRef.current = epoch;
    let cancelled = false;
    const chunks: string[][] = [];
    const registeredPaths: string[] = [];
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
      const slice = missing.slice(i, i + BATCH_SIZE);
      slice.forEach((p) => {
        inFlightRef.current.add(p);
        registeredPaths.push(p);
      });
      chunks.push(slice);
    }

    const commitEntries = (entries: Array<[string, ThumbnailCacheEntry]>) => {
      const next = new Map(thumbCacheRef.current);
      for (const [key, value] of entries) {
        next.delete(key);
        next.set(key, value);
      }
      if (next.size > MAX_CACHE_ENTRIES) {
        const excess = next.size - MAX_CACHE_ENTRIES;
        const keys = next.keys();
        for (let i = 0; i < excess; i += 1) {
          const oldest = keys.next().value;
          if (oldest !== undefined) {
            next.delete(oldest);
          }
        }
      }
      thumbCacheRef.current = next;
      setThumbCache(next);
    };

    const run = async () => {
      try {
        for (const batch of chunks) {
          if (cancelled || queueEpochRef.current !== epoch) {
            batch.forEach((p) => inFlightRef.current.delete(p));
            continue;
          }
          try {
            const results = await invoke<ThumbnailResult[]>('get_thumbnails_batch', {
              paths: batch,
            });
            if (cancelled || queueEpochRef.current !== epoch) {
              continue;
            }
            const seen = new Set<string>();
            const entries: Array<[string, ThumbnailCacheEntry]> = [];
            for (const entry of results) {
              seen.add(entry.path);
              entries.push([
                entry.path,
                entry.dataUrl ? { status: 'ok', dataUrl: entry.dataUrl } : { status: 'empty' },
              ]);
            }
            for (const p of batch) {
              if (!seen.has(p)) {
                entries.push([p, { status: 'empty' }]);
              }
            }
            commitEntries(entries);
          } catch {
            if (!cancelled && queueEpochRef.current === epoch) {
              commitEntries(batch.map((p) => [p, { status: 'empty' }]));
            }
          } finally {
            batch.forEach((p) => inFlightRef.current.delete(p));
          }
        }
      } finally {
        registeredPaths.forEach((p) => inFlightRef.current.delete(p));
        if (skippedInFlight && !cancelled && mountedRef.current) {
          setRetryTick((prev) => prev + 1);
        }
      }
    };

    void run();

    return () => {
      cancelled = true;
      if (queueEpochRef.current === epoch) {
        queueEpochRef.current += 1;
      }
      registeredPaths.forEach((p) => inFlightRef.current.delete(p));
    };
  }, [visibleItems, retryTick, dataVersion]);

  const handleCardMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, rowIndex: number, isSelected: boolean) => {
      if (e.button !== 0) return;
      const options = {
        isShift: e.shiftKey,
        isMeta: e.metaKey,
        isCtrl: e.ctrlKey,
      };
      if (!isSelected || hasModifierKey(e, { includeAlt: false })) {
        onSelect(rowIndex, options);
        pendingSelectRef.current = null;
        return;
      }
      pendingSelectRef.current = { rowIndex, options };
    },
    [onSelect],
  );

  const handleCardMouseUp = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, rowIndex: number) => {
      if (e.button !== 0) return;
      const pending = pendingSelectRef.current;
      if (!pending || pending.rowIndex !== rowIndex) return;
      pendingSelectRef.current = null;
      onSelect(pending.rowIndex, pending.options);
    },
    [onSelect],
  );

  const handleDragStart = useCallback(
    (e: DragEvent<HTMLDivElement>, item: SearchResultItem, isSelected: boolean) => {
      if (!item.path || !e.dataTransfer) return;
      pendingSelectRef.current = null;
      const isDraggingSelected = isSelected && selectedPathsForDrag.length > 0;
      const pathsToDrag = isDraggingSelected ? [...selectedPathsForDrag] : [item.path];
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', pathsToDrag.join('\n'));
      void startNativeFileDrag({ paths: pathsToDrag, icon: item.icon });
    },
    [selectedPathsForDrag],
  );

  if (items.length === 0) {
    return (
      <div className="velo-grid-empty">
        <div className="velo-grid-empty__icon">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
            <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
            <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
            <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
          </svg>
        </div>
        <p className="velo-grid-empty__title">{emptyTitle}</p>
        <p className="velo-grid-empty__desc">{emptyDescription}</p>
      </div>
    );
  }

  return (
    <div className="velo-grid-scroll" ref={scrollRef}>
      <div className="velo-grid" role="listbox" aria-label="文件缩略图网格" aria-multiselectable="true">
        {visibleItems.map((item, index) => {
          const isSelected = selectedIndices.has(index);
          const isDir = item.metadata?.type === 1;
          const { name, directory } = splitPath(item.path);
          const sizeBytes = item.metadata?.size ?? item.size;
          const cacheEntry = thumbCache.get(item.path);
          const thumbUrl = cacheEntry?.status === 'ok' ? cacheEntry.dataUrl : null;
          const badge = getExtensionBadge(item.path, isDir);

          return (
            <div
              key={`${item.path}-${index}`}
              ref={(el) => {
                cardRefs.current[index] = el;
              }}
              role="option"
              aria-selected={isSelected}
              className={`velo-card${isSelected ? ' is-selected' : ''}`}
              data-grid-index={index}
              data-grid-path={item.path}
              title={item.path}
              draggable={true}
              onMouseDown={(e) => handleCardMouseDown(e, index, isSelected)}
              onMouseUp={(e) => handleCardMouseUp(e, index)}
              onDoubleClick={(e) => {
                e.preventDefault();
                onOpen(item.path);
              }}
              onContextMenu={(e) => {
                if (onContextMenu) {
                  e.preventDefault();
                  onContextMenu(e, item.path, index);
                }
              }}
              onDragStart={(e) => handleDragStart(e, item, isSelected)}
            >
              <div className="velo-card__stage">
                {thumbUrl ? (
                  <img
                    className="velo-card__thumb"
                    src={thumbUrl}
                    alt={name || item.path}
                    loading="lazy"
                    draggable={false}
                  />
                ) : item.icon ? (
                  <img
                    className="velo-card__icon"
                    src={item.icon}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                  />
                ) : (
                  <div className={`velo-card__glyph${isDir ? ' is-dir' : ''}`}>
                    {renderCardFallbackIcon(isDir)}
                  </div>
                )}

                {!isDir && sizeBytes != null ? (
                  <span className="velo-card__size-badge velo-tabular">
                    {formatBytes(sizeBytes)}
                  </span>
                ) : null}
                {!thumbUrl ? <span className="velo-card__ext-badge">{badge}</span> : null}
              </div>

              <div className="velo-card__footer">
                <div className="velo-card__name">{middleEllipsis(name || item.path)}</div>
                <div className="velo-card__parent">{directory}</div>
              </div>
            </div>
          );
        })}
      </div>

      {hasMore ? (
        <div className="velo-grid-more" ref={sentinelRef}>
          <span className="velo-grid-more__count velo-tabular">
            已显示 {visibleItems.length.toLocaleString()} / {items.length.toLocaleString()} 项
          </span>
          <button type="button" className="velo-btn velo-btn--secondary" onClick={loadMore}>
            加载更多 ({Math.min(PAGE_SIZE, items.length - visibleCount)})
          </button>
        </div>
      ) : items.length > PAGE_SIZE ? (
        <div className="velo-grid-more velo-grid-more--done">
          <span className="velo-grid-more__count velo-tabular">
            已显示全部 {items.length.toLocaleString()} 项
          </span>
        </div>
      ) : null}
    </div>
  );
}
