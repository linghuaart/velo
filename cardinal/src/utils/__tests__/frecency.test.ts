import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearFrecencyRecords,
  computeFrecencyScoreMap,
  FRECENCY_HALF_LIFE_MS,
  FRECENCY_STORAGE_KEY,
  getRecentOpenedFiles,
  loadFrecencyRecords,
  MAX_FRECENCY_ENTRIES,
  recordFileOpen,
  removeFrecencyPaths,
} from '../frecency';

describe('frecency habit tracker', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('returns an empty list when storage is empty or corrupted', () => {
    expect(loadFrecencyRecords()).toEqual([]);

    window.localStorage.setItem(FRECENCY_STORAGE_KEY, '{not valid json');
    expect(loadFrecencyRecords()).toEqual([]);

    window.localStorage.setItem(FRECENCY_STORAGE_KEY, JSON.stringify({ path: '/a' }));
    expect(loadFrecencyRecords()).toEqual([]);
  });

  it('records file opens, increments count, and persists to localStorage', () => {
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 5_000;

    recordFileOpen('/Users/demo/notes.md', t1);
    const updated = recordFileOpen('/Users/demo/notes.md', t2);

    expect(updated).toEqual([{ path: '/Users/demo/notes.md', count: 2, lastOpenedAt: t2 }]);
    expect(loadFrecencyRecords()).toEqual(updated);
  });

  it('ignores empty or whitespace-only paths without modifying stored records', () => {
    recordFileOpen('/Users/demo/keep.pdf', 1_000);
    const afterEmpty = recordFileOpen('', 2_000);
    const afterSpaces = recordFileOpen('   ', 3_000);

    expect(afterEmpty).toEqual([{ path: '/Users/demo/keep.pdf', count: 1, lastOpenedAt: 1_000 }]);
    expect(afterSpaces).toEqual(afterEmpty);
  });

  it('deduplicates and filters invalid entries on load', () => {
    window.localStorage.setItem(
      FRECENCY_STORAGE_KEY,
      JSON.stringify([
        { path: '/a.txt', count: 2, lastOpenedAt: 100 },
        { path: '/a.txt', count: 3, lastOpenedAt: 500 },
        { path: '', count: 1, lastOpenedAt: 900 },
        { path: '/bad-count.txt', count: 0, lastOpenedAt: 900 },
        { path: '/bad-time.txt', count: 1, lastOpenedAt: 'nope' },
        null,
      ]),
    );

    expect(loadFrecencyRecords()).toEqual([{ path: '/a.txt', count: 5, lastOpenedAt: 500 }]);
  });

  it('computes half-life decayed scores proportional to ln(count + 1)', () => {
    const now = 1_700_000_000_000;
    const scores = computeFrecencyScoreMap(
      [
        { path: '/recent-once', count: 1, lastOpenedAt: now },
        { path: '/recent-many', count: 10, lastOpenedAt: now },
        { path: '/week-old-once', count: 1, lastOpenedAt: now - FRECENCY_HALF_LIFE_MS },
        { path: '/two-weeks-old-once', count: 1, lastOpenedAt: now - 2 * FRECENCY_HALF_LIFE_MS },
      ],
      now,
    );

    expect(scores['/recent-once']).toBeCloseTo(Math.log(2), 6);
    expect(scores['/recent-many']).toBeCloseTo(Math.log(11), 6);
    expect(scores['/week-old-once']).toBeCloseTo(Math.log(2) * 0.5, 6);
    expect(scores['/two-weeks-old-once']).toBeCloseTo(Math.log(2) * 0.25, 6);
    expect(scores['/recent-many']).toBeGreaterThan(scores['/recent-once']);
    expect(scores['/recent-once']).toBeGreaterThan(scores['/week-old-once']);
  });

  it('returns recent files sorted by lastOpenedAt descending and respects limit', () => {
    recordFileOpen('/old.txt', 1_000);
    recordFileOpen('/newest.txt', 3_000);
    recordFileOpen('/middle.txt', 2_000);

    expect(getRecentOpenedFiles().map((r) => r.path)).toEqual([
      '/newest.txt',
      '/middle.txt',
      '/old.txt',
    ]);
    expect(getRecentOpenedFiles(2).map((r) => r.path)).toEqual(['/newest.txt', '/middle.txt']);
    expect(getRecentOpenedFiles(0)).toEqual([]);
  });

  it('evicts lowest-scoring entries beyond MAX_FRECENCY_ENTRIES', () => {
    const baseTime = 1_700_000_000_000;
    const seed = Array.from({ length: MAX_FRECENCY_ENTRIES }, (_, index) => ({
      path: `/file-${index}.txt`,
      count: index === 0 ? 50 : 1,
      lastOpenedAt: index === 0 ? baseTime - FRECENCY_HALF_LIFE_MS : baseTime + index * 1000,
    }));
    window.localStorage.setItem(FRECENCY_STORAGE_KEY, JSON.stringify(seed));

    const after = recordFileOpen('/brand-new.txt', baseTime + MAX_FRECENCY_ENTRIES * 1000);
    expect(after).toHaveLength(MAX_FRECENCY_ENTRIES);

    const paths = new Set(after.map((r) => r.path));
    expect(paths.has('/brand-new.txt')).toBe(true);
    expect(paths.has('/file-0.txt')).toBe(true);
    expect(paths.has('/file-1.txt')).toBe(false);
  });

  it('clears persisted records cleanly', () => {
    recordFileOpen('/a.txt', 1_000);
    clearFrecencyRecords();
    expect(loadFrecencyRecords()).toEqual([]);
    expect(window.localStorage.getItem(FRECENCY_STORAGE_KEY)).toBeNull();
  });

  it('removes trashed file and descendant directory paths from frecency records', () => {
    recordFileOpen('/Users/demo/keep.txt', 1_000);
    recordFileOpen('/Users/demo/trash-me.txt', 2_000);
    recordFileOpen('/Users/demo/old-dir/nested.pdf', 3_000);

    const remaining = removeFrecencyPaths(['/Users/demo/trash-me.txt', '/Users/demo/old-dir']);
    expect(remaining.map((r) => r.path)).toEqual(['/Users/demo/keep.txt']);
    expect(loadFrecencyRecords().map((r) => r.path)).toEqual(['/Users/demo/keep.txt']);
  });
});
