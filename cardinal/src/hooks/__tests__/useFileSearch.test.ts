import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { SlabIndex } from '../../types/slab';
import { DIRECTORY_SCOPE_OPEN_STORAGE_KEY, useFileSearch } from '../useFileSearch';
import { SearchStatusCode } from '../../types/ipc';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

const searchResponse = (results: SlabIndex[] = [], noiseHiddenCount?: number) => ({
  results,
  highlights: [],
  statusCode: SearchStatusCode.OK,
  ...(noiseHiddenCount !== undefined ? { noiseHiddenCount } : {}),
});

const mockSearchSuccess = (results: SlabIndex[] = [], noiseHiddenCount?: number) => {
  mockedInvoke.mockImplementation((command: string) => {
    if (command === 'get_app_status') {
      return Promise.resolve('Ready');
    }
    if (command === 'search') {
      return Promise.resolve(searchResponse(results, noiseHiddenCount));
    }
    return Promise.resolve(null);
  });
};

const mockSearchCancelled = () => {
  mockedInvoke.mockImplementation((command: string) => {
    if (command === 'get_app_status') {
      return Promise.resolve('Ready');
    }
    if (command === 'search') {
      return Promise.resolve({
        results: [],
        highlights: [],
        statusCode: SearchStatusCode.CANCELLED,
      });
    }
    return Promise.resolve(null);
  });
};

const renderReadySearchHook = async () => {
  const rendered = renderHook(() => useFileSearch());
  await waitFor(() => expect(rendered.result.current.state.initialFetchCompleted).toBe(true));
  return rendered;
};

describe('useFileSearch', () => {
  beforeEach(() => {
    window.localStorage.setItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY, 'false');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('reuses backend results array without copying', async () => {
    const backendResults = [1, 2, 3] as SlabIndex[];
    mockSearchSuccess(backendResults);
    const { result } = await renderReadySearchHook();

    expect(result.current.state.results).toBe(backendResults);
    expect(result.current.state.resultCount).toBe(backendResults.length);
  });

  it('ignores results when backend returns CANCELLED status', async () => {
    const initialResults = [1, 2, 3] as SlabIndex[];
    mockSearchSuccess(initialResults);
    const { result } = await renderReadySearchHook();
    expect(result.current.state.results).toBe(initialResults);

    mockSearchCancelled();

    act(() => {
      result.current.queueSearch('new query', { immediate: true });
    });

    // Cancelled results should not overwrite state, and loading should settle.
    await waitFor(() => {
      expect(result.current.state.results).toBe(initialResults);
      expect(result.current.state.currentQuery).toBe(''); // Query doesn't update on cancelled search
      expect(result.current.state.showLoadingUI).toBe(false);
      expect(result.current.state.initialFetchCompleted).toBe(true);
    });
  });

  it('does not send directory scope while the scope input is inactive', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();
    mockedInvoke.mockClear();

    act(() => {
      result.current.queueDirectorySearch('Projects', { immediate: true });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('search', {
        query: null,
        directoryQuery: null,
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
    });
  });

  it('re-runs search when directory scope is toggled and controls the directory payload', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();

    act(() => {
      result.current.queueDirectorySearch('Projects', { immediate: true });
    });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: null,
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
    });

    mockedInvoke.mockClear();
    act(() => {
      result.current.queueDirectoryScopeOpen(true);
    });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: 'Projects',
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
      expect(result.current.state.currentDirectoryQuery).toBe('Projects');
      expect(window.localStorage.getItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY)).toBe('true');
    });

    mockedInvoke.mockClear();
    act(() => {
      result.current.queueDirectoryScopeOpen(false);
    });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: null,
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
      expect(result.current.state.currentDirectoryQuery).toBe('');
      expect(window.localStorage.getItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY)).toBe('false');
    });
  });

  it('hydrates persisted directory scope open state', async () => {
    window.localStorage.setItem(DIRECTORY_SCOPE_OPEN_STORAGE_KEY, 'true');
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();

    expect(result.current.searchParams.directoryScopeOpen).toBe(true);

    act(() => {
      result.current.queueDirectorySearch('Projects', { immediate: true });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: 'Projects',
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
    });
  });

  it('passes whitespace directory scope through when the scope is active', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();

    act(() => {
      result.current.queueDirectorySearch('   ', { immediate: true });
    });
    act(() => {
      result.current.queueDirectoryScopeOpen(true);
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: null,
        directoryQuery: '   ',
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
      expect(result.current.state.currentDirectoryQuery).toBe('   ');
    });
  });

  it('passes whitespace query through to search', async () => {
    mockSearchSuccess();
    const { result } = await renderReadySearchHook();
    mockedInvoke.mockClear();

    act(() => {
      result.current.queueSearch('   ', { immediate: true });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenLastCalledWith('search', {
        query: '   ',
        directoryQuery: null,
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
      expect(result.current.state.currentQuery).toBe('   ');
    });
  });

  it('tracks noiseHiddenCount and re-runs search when cleanMode changes', async () => {
    mockSearchSuccess([1, 2] as SlabIndex[], 42);
    const { result } = await renderReadySearchHook();
    expect(result.current.state.noiseHiddenCount).toBe(42);

    act(() => {
      result.current.queueSearch('readme', { immediate: true });
    });
    await waitFor(() => {
      expect(result.current.state.currentQuery).toBe('readme');
    });

    mockedInvoke.mockClear();
    mockSearchSuccess([1, 2, 3] as SlabIndex[], 0);
    act(() => {
      result.current.updateSearchParams({ cleanMode: false });
    });

    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('search', {
        query: 'readme',
        directoryQuery: null,
        options: {
          caseInsensitive: true,
          cleanMode: false,
        },
      });
      expect(result.current.state.noiseHiddenCount).toBe(0);
    });
  });

  it('skips initial empty IPC search when suppressEmptySearch is enabled and supports force browse', async () => {
    mockSearchSuccess([7, 8] as SlabIndex[], 5);
    const { result } = renderHook(() => useFileSearch({ suppressEmptySearch: true }));

    await waitFor(() => expect(result.current.state.initialFetchCompleted).toBe(true));

    const searchCalls = mockedInvoke.mock.calls.filter(([cmd]) => cmd === 'search');
    expect(searchCalls).toHaveLength(0);
    expect(result.current.state.results).toEqual([]);
    expect(result.current.state.resultCount).toBe(0);
    expect(result.current.state.noiseHiddenCount).toBe(0);
    expect(result.current.state.durationMs).toBeNull();
    expect(result.current.state.showLoadingUI).toBe(false);

    // Non-empty query runs IPC normally
    act(() => {
      result.current.queueSearch('velo', { immediate: true });
    });
    await waitFor(() => {
      expect(result.current.state.results).toEqual([7, 8]);
      expect(result.current.state.noiseHiddenCount).toBe(5);
    });

    // Clearing back to empty skips IPC and resets to idle empty
    mockedInvoke.mockClear();
    act(() => {
      result.current.queueSearch('', { immediate: true });
    });
    await waitFor(() => {
      expect(result.current.state.results).toEqual([]);
      expect(result.current.state.noiseHiddenCount).toBe(0);
      expect(result.current.state.durationMs).toBeNull();
    });
    expect(mockedInvoke.mock.calls.filter(([cmd]) => cmd === 'search')).toHaveLength(0);

    // Force bypasses empty suppression
    act(() => {
      result.current.queueSearch('', { immediate: true, force: true });
    });
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledWith('search', {
        query: null,
        directoryQuery: null,
        options: {
          caseInsensitive: true,
          cleanMode: true,
        },
      });
      expect(result.current.state.results).toEqual([7, 8]);
    });
  });
});
