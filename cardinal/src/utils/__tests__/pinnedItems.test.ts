import { beforeEach, describe, expect, it } from 'vitest';
import {
  isPathPinned,
  loadPinnedItems,
  MAX_PINNED_ITEMS,
  PINNED_ITEMS_STORAGE_KEY,
  removePinnedPaths,
  savePinnedItems,
  togglePinnedItem,
} from '../pinnedItems';

describe('pinnedItems', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('returns empty array when storage is empty or corrupted', () => {
    expect(loadPinnedItems()).toEqual([]);

    window.localStorage.setItem(PINNED_ITEMS_STORAGE_KEY, '{not-json');
    expect(loadPinnedItems()).toEqual([]);

    window.localStorage.setItem(PINNED_ITEMS_STORAGE_KEY, JSON.stringify({ path: '/a' }));
    expect(loadPinnedItems()).toEqual([]);
  });

  it('sanitizes invalid entries, deduplicates paths, and caps at MAX_PINNED_ITEMS', () => {
    const raw = [
      null,
      { path: '   ', pinnedAt: 1 },
      { path: '/a', pinnedAt: 10 },
      { path: '/a', pinnedAt: 20 },
      { path: '/b', pinnedAt: Number.NaN },
      ...Array.from({ length: MAX_PINNED_ITEMS + 3 }, (_, idx) => ({
        path: `/item-${idx}`,
        pinnedAt: idx + 100,
      })),
    ];

    window.localStorage.setItem(PINNED_ITEMS_STORAGE_KEY, JSON.stringify(raw));
    const loaded = loadPinnedItems();
    expect(loaded).toHaveLength(MAX_PINNED_ITEMS);
    expect(loaded[0]).toEqual({ path: '/a', pinnedAt: 10 });
    expect(loaded[1]).toEqual({ path: '/b', pinnedAt: 0 });
  });

  it('saves items cleanly and checks membership via isPathPinned', () => {
    savePinnedItems([
      { path: '/repo/README.md', pinnedAt: 1000 },
      { path: '/repo/src/App.tsx', pinnedAt: 2000 },
    ]);

    const loaded = loadPinnedItems();
    expect(loaded).toEqual([
      { path: '/repo/README.md', pinnedAt: 1000 },
      { path: '/repo/src/App.tsx', pinnedAt: 2000 },
    ]);
    expect(isPathPinned(loaded, '/repo/README.md')).toBe(true);
    expect(isPathPinned(loaded, '/repo/missing.ts')).toBe(false);
    expect(isPathPinned(loaded, '')).toBe(false);
  });

  it('toggles items on at front, toggles existing off, and caps at 12', () => {
    let items = togglePinnedItem('/first', 100);
    expect(items).toEqual([{ path: '/first', pinnedAt: 100 }]);

    items = togglePinnedItem('/second', 200);
    expect(items).toEqual([
      { path: '/second', pinnedAt: 200 },
      { path: '/first', pinnedAt: 100 },
    ]);

    // Blank path is ignored
    expect(togglePinnedItem('   ', 300)).toEqual(items);

    // Toggle off
    items = togglePinnedItem('/first', 400);
    expect(items).toEqual([{ path: '/second', pinnedAt: 200 }]);

    // Fill beyond cap
    for (let i = 0; i < MAX_PINNED_ITEMS + 2; i += 1) {
      items = togglePinnedItem(`/p/${i}`, 1000 + i);
    }
    expect(items).toHaveLength(MAX_PINNED_ITEMS);
    expect(items[0]).toEqual({ path: `/p/${MAX_PINNED_ITEMS + 1}`, pinnedAt: 1000 + MAX_PINNED_ITEMS + 1 });
    expect(loadPinnedItems()).toEqual(items);
  });

  it('removes trashed/deleted paths and persists the updated list', () => {
    savePinnedItems([
      { path: '/keep-1', pinnedAt: 1 },
      { path: '/drop-1', pinnedAt: 2 },
      { path: '/keep-2', pinnedAt: 3 },
      { path: '/drop-2', pinnedAt: 4 },
    ]);

    const next = removePinnedPaths(['/drop-1', '/missing', '', '/drop-2']);
    expect(next).toEqual([
      { path: '/keep-1', pinnedAt: 1 },
      { path: '/keep-2', pinnedAt: 3 },
    ]);
    expect(loadPinnedItems()).toEqual(next);
  });

  it('is a no-op when removePinnedPaths has no matching targets', () => {
    savePinnedItems([{ path: '/only', pinnedAt: 42 }]);
    expect(removePinnedPaths([])).toEqual([{ path: '/only', pinnedAt: 42 }]);
    expect(removePinnedPaths(['/other'])).toEqual([{ path: '/only', pinnedAt: 42 }]);
  });
});
