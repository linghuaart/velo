import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DownloadEvent } from '@tauri-apps/plugin-updater';
import { useUpdater, type UpdaterCheckResult } from '../useUpdater';

describe('useUpdater', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('transitions to up-to-date on manual check when no update is available', async () => {
    const checkFn = vi.fn().mockResolvedValue(null);
    const { result } = renderHook(() =>
      useUpdater({
        autoCheckOnMount: false,
        checkFn,
      }),
    );

    expect(result.current.status).toBe('idle');

    await act(async () => {
      await result.current.checkForUpdates();
    });

    expect(checkFn).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('up-to-date');
    expect(result.current.updateInfo).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('handles available -> downloading progress -> ready -> relaunch', async () => {
    let emitProgress: ((event: DownloadEvent) => void) | undefined;
    let resolveDownload: (() => void) | undefined;

    const downloadAndInstall = vi.fn(
      (onEvent?: (event: DownloadEvent) => void) =>
        new Promise<void>((resolve) => {
          emitProgress = onEvent;
          resolveDownload = resolve;
        }),
    );
    const close = vi.fn().mockResolvedValue(undefined);
    const update: UpdaterCheckResult = {
      version: '1.3.0',
      date: '2026-12-28T10:00:00Z',
      body: 'Faster indexing and bug fixes',
      downloadAndInstall,
      close,
    };
    const checkFn = vi.fn().mockResolvedValue(update);
    const relaunchFn = vi.fn().mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useUpdater({
        autoCheckOnMount: false,
        checkFn,
        relaunchFn,
      }),
    );

    await act(async () => {
      await result.current.checkForUpdates();
    });

    expect(result.current.status).toBe('available');
    expect(result.current.updateInfo).toEqual({
      version: '1.3.0',
      date: '2026-12-28T10:00:00Z',
      notes: 'Faster indexing and bug fixes',
    });

    let installPromise!: Promise<void>;
    act(() => {
      installPromise = result.current.installAndRelaunch();
    });

    expect(result.current.status).toBe('downloading');
    expect(result.current.progress).toBe(0);

    act(() => {
      emitProgress?.({ event: 'Started', data: { contentLength: 1000 } });
      emitProgress?.({ event: 'Progress', data: { chunkLength: 450 } });
    });
    expect(result.current.progress).toBe(45);

    act(() => {
      emitProgress?.({ event: 'Progress', data: { chunkLength: 350 } });
    });
    expect(result.current.progress).toBe(80);

    await act(async () => {
      emitProgress?.({ event: 'Finished' });
      resolveDownload?.();
      await installPromise;
    });

    expect(result.current.progress).toBe(100);
    expect(result.current.status).toBe('ready');
    expect(relaunchFn).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
  });

  it('swallows silent auto-check errors and stays idle', async () => {
    vi.useFakeTimers();
    const checkFn = vi.fn().mockRejectedValue(new Error('Network offline'));

    const { result } = renderHook(() =>
      useUpdater({
        autoCheckOnMount: true,
        delayMs: 6000,
        checkFn,
      }),
    );

    expect(checkFn).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(checkFn).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('idle');
    expect(result.current.error).toBeNull();
  });

  it('surfaces a readable error on manual check failure', async () => {
    const checkFn = vi.fn().mockRejectedValue(new Error('Release manifest unreachable'));

    const { result } = renderHook(() =>
      useUpdater({
        autoCheckOnMount: false,
        checkFn,
      }),
    );

    await act(async () => {
      await result.current.checkForUpdates();
    });

    expect(checkFn).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe('Release manifest unreachable');
  });
});
