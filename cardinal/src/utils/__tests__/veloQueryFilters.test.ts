import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyCategoryFilter,
  applyDateFilter,
  applySizeFilter,
  applySyntaxSuggestion,
  BUILTIN_SMART_PRESETS,
  CATEGORY_TOKEN_MAP,
  clearManagedFilters,
  detectActiveFilters,
  formatBytes,
  formatDirectoryScopeQuery,
  formatPercent,
  getSyntaxSuggestions,
  loadSavedSearches,
  normalizeDirectoryScopeForCompare,
  SAVED_SEARCHES_STORAGE_KEY,
  saveSavedSearches,
} from '../veloQueryFilters';

describe('veloQueryFilters', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  describe('detectActiveFilters', () => {
    it('returns default values for empty or plain queries', () => {
      expect(detectActiveFilters('')).toEqual({
        category: 'all',
        size: 'any',
        date: 'any',
      });
      expect(detectActiveFilters('annual report')).toEqual({
        category: 'all',
        size: 'any',
        date: 'any',
      });
    });

    it('detects category, size, and date tokens case-insensitively', () => {
      expect(detectActiveFilters('report DOC: SIZE:>100mb DM:PASTWEEK')).toEqual({
        category: 'doc',
        size: '100mb',
        date: 'week',
      });
    });

    it('detects image and code ext: sets even when reordered', () => {
      expect(detectActiveFilters('ext:webp;png;jpg;jpeg;gif;heic;svg;tiff;bmp;ico')).toEqual({
        category: 'image',
        size: 'any',
        date: 'any',
      });
      expect(detectActiveFilters(`${CATEGORY_TOKEN_MAP.code} App`)).toEqual({
        category: 'code',
        size: 'any',
        date: 'any',
      });
    });

    it('ignores filter-like tokens inside quotes', () => {
      expect(detectActiveFilters('"folder: notes" "size:>1GB"')).toEqual({
        category: 'all',
        size: 'any',
        date: 'any',
      });
    });
  });

  describe('apply / replace / clear filters', () => {
    it('applies and replaces category filters while preserving user keywords', () => {
      const withFolder = applyCategoryFilter('design', 'folder');
      expect(withFolder).toBe('folder: design');

      const replaced = applyCategoryFilter(withFolder, 'video');
      expect(replaced).toBe('video: design');

      const cleared = applyCategoryFilter(replaced, 'all');
      expect(cleared).toBe('design');
    });

    it('applies and replaces size filters', () => {
      const step1 = applySizeFilter('backup', '10mb');
      expect(step1).toBe('backup size:>10MB');

      const step2 = applySizeFilter(step1, '1gb');
      expect(step2).toBe('backup size:>1GB');

      const cleared = applySizeFilter(step2, 'any');
      expect(cleared).toBe('backup');
    });

    it('applies and replaces date filters', () => {
      const step1 = applyDateFilter('invoice', 'today');
      expect(step1).toBe('invoice dm:today');

      const step2 = applyDateFilter(step1, 'month');
      expect(step2).toBe('invoice dm:pastmonth');

      const cleared = applyDateFilter(step2, 'any');
      expect(cleared).toBe('invoice');
    });

    it('clears all managed filters without touching user terms or quoted strings', () => {
      const query = 'folder: "size:>1GB" quarterly dm:today size:>100MB !draft';
      expect(clearManagedFilters(query)).toBe('"size:>1GB" quarterly !draft');
    });
  });

  describe('syntax suggestions', () => {
    it('returns full operator list for empty query or trailing space', () => {
      const all = getSyntaxSuggestions('', 0);
      expect(all.length).toBeGreaterThanOrEqual(12);
      expect(all.some((item) => item.token === 'ext:')).toBe(true);
      expect(all.some((item) => item.token === 'size:')).toBe(true);
      expect(all.some((item) => item.token === 'dm:')).toBe(true);
      expect(all.some((item) => item.token === '!')).toBe(true);

      const afterSpace = getSyntaxSuggestions('report ', 7);
      expect(afterSpace.length).toBe(all.length);
    });

    it('filters operators by prefix or description', () => {
      const sizeMatches = getSyntaxSuggestions('si', 2);
      expect(sizeMatches[0]?.token).toBe('size:');

      const tagMatches = getSyntaxSuggestions('tag', 3);
      expect(tagMatches.some((item) => item.token === 'tag:')).toBe(true);
    });

    it('returns contextual value suggestions after dm: and size:', () => {
      const dmValues = getSyntaxSuggestions('report dm:', 10);
      expect(dmValues.some((item) => item.token === 'dm:today')).toBe(true);
      expect(dmValues.some((item) => item.token === 'dm:pastweek')).toBe(true);

      const sizeValues = getSyntaxSuggestions('size:>1', 7);
      expect(sizeValues.some((item) => item.token === 'size:>10MB')).toBe(true);
      expect(sizeValues.some((item) => item.token === 'size:>100MB')).toBe(true);
      expect(sizeValues.some((item) => item.token === 'size:>1GB')).toBe(true);
    });

    it('returns empty list inside quoted text', () => {
      expect(getSyntaxSuggestions('"size: test"', 6)).toEqual([]);
    });

    it('replaces active token cleanly when applying a suggestion', () => {
      const prefixInsert = applySyntaxSuggestion('report si', 9, 'size:');
      expect(prefixInsert).toEqual({
        nextQuery: 'report size:',
        nextCursorPos: 12,
      });

      const standaloneInsert = applySyntaxSuggestion('fo report', 2, 'folder:');
      expect(standaloneInsert).toEqual({
        nextQuery: 'folder: report',
        nextCursorPos: 7,
      });

      const appendValue = applySyntaxSuggestion('report dm:', 10, 'dm:today');
      expect(appendValue).toEqual({
        nextQuery: 'report dm:today ',
        nextCursorPos: 16,
      });
    });
  });

  describe('presets and saved searches persistence', () => {
    it('defines all six built-in smart presets', () => {
      expect(BUILTIN_SMART_PRESETS).toHaveLength(6);
      expect(BUILTIN_SMART_PRESETS.every((preset) => preset.builtin === true)).toBe(true);
    });

    it('persists and loads custom saved searches safely', () => {
      saveSavedSearches([
        ...BUILTIN_SMART_PRESETS,
        { id: 'custom-1', name: '设计稿', query: 'ext:fig;sketch', directoryQuery: '~/Design' },
      ]);

      const raw = window.localStorage.getItem(SAVED_SEARCHES_STORAGE_KEY);
      expect(raw).toBeTruthy();

      const loaded = loadSavedSearches();
      expect(loaded).toEqual([
        { id: 'custom-1', name: '设计稿', query: 'ext:fig;sketch', directoryQuery: '~/Design' },
      ]);
    });

    it('handles corrupted localStorage JSON gracefully', () => {
      window.localStorage.setItem(SAVED_SEARCHES_STORAGE_KEY, '{not-json');
      expect(loadSavedSearches()).toEqual([]);
    });
  });

  describe('formatting helpers', () => {
    it('formats byte counts clearly across units', () => {
      expect(formatBytes(null)).toBe('—');
      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(512)).toBe('512 B');
      expect(formatBytes(1536)).toBe('1.50 KB');
      expect(formatBytes(10 * 1024 * 1024)).toBe('10.0 MB');
      expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB');
    });

    it('formats percentage shares cleanly', () => {
      expect(formatPercent(0)).toBe('0%');
      expect(formatPercent(0.0005)).toBe('<0.1%');
      expect(formatPercent(0.045)).toBe('4.5%');
      expect(formatPercent(0.423)).toBe('42%');
    });

    it('formats directory scope paths with trailing slash and quotes when containing spaces', () => {
      expect(formatDirectoryScopeQuery('')).toBe('');
      expect(formatDirectoryScopeQuery('/')).toBe('/');
      expect(formatDirectoryScopeQuery('/Users/demo/Desktop')).toBe('/Users/demo/Desktop/');
      expect(formatDirectoryScopeQuery('/Users/demo/Desktop/')).toBe('/Users/demo/Desktop/');
      expect(
        formatDirectoryScopeQuery('/Users/demo/Library/Application Support/LarkShell'),
      ).toBe('"/Users/demo/Library/Application Support/LarkShell/"');
      expect(
        normalizeDirectoryScopeForCompare(
          '"/Users/demo/Library/Application Support/LarkShell/"',
        ),
      ).toBe('/Users/demo/Library/Application Support/LarkShell');
    });
  });
});
