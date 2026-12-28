import { useCallback, useEffect, useRef, useState } from 'react';
import type { DownloadEvent } from '@tauri-apps/plugin-updater';

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'up-to-date'
  | 'error';

export type UpdateInfo = {
  version: string;
  date?: string;
  notes?: string;
};

export type UpdaterCheckResult = {
  version: string;
  date?: string;
  body?: string;
  downloadAndInstall: (onEvent?: (event: DownloadEvent) => void) => Promise<void>;
  close?: () => Promise<void>;
};

export type UseUpdaterOptions = {
  autoCheckOnMount?: boolean;
  delayMs?: number;
  /** Optional dependency injection for unit tests. */
  checkFn?: () => Promise<UpdaterCheckResult | null>;
  /** Optional dependency injection for unit tests. */
  relaunchFn?: () => Promise<void>;
};

export type UseUpdaterResult = {
  status: UpdaterStatus;
  updateInfo: UpdateInfo | null;
  progress: number;
  error: string | null;
  checkForUpdates: (options?: { silent?: boolean }) => Promise<void>;
  installAndRelaunch: () => Promise<void>;
};

const DEFAULT_AUTO_CHECK_DELAY_MS = 6000;

function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim().length > 0) {
    return err;
  }
  return 'Update check failed';
}

async function defaultCheckForUpdate(): Promise<UpdaterCheckResult | null> {
  const updater = await import('@tauri-apps/plugin-updater');
  if (typeof updater.check !== 'function') {
    throw new Error('Updater plugin is unavailable');
  }
  return updater.check();
}

async function defaultRelaunchApp(): Promise<void> {
  const processPlugin = await import('@tauri-apps/plugin-process');
  if (typeof processPlugin.relaunch !== 'function') {
    throw new Error('Process relaunch plugin is unavailable');
  }
  await processPlugin.relaunch();
}

function closeUpdateSafely(update: UpdaterCheckResult | null): void {
  if (!update || typeof update.close !== 'function') {
    return;
  }
  void update.close().catch(() => {
    // Ignore close errors when releasing backend update handles.
  });
}

export function useUpdater(options: UseUpdaterOptions = {}): UseUpdaterResult {
  const {
    autoCheckOnMount = true,
    delayMs = DEFAULT_AUTO_CHECK_DELAY_MS,
    checkFn,
    relaunchFn,
  } = options;

  const [status, setStatus] = useState<UpdaterStatus>('idle');
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);

  const isMountedRef = useRef<boolean>(true);
  const isCheckingRef = useRef<boolean>(false);
  const isInstallingRef = useRef<boolean>(false);
  const pendingUpdateRef = useRef<UpdaterCheckResult | null>(null);
  const checkFnRef = useRef<(() => Promise<UpdaterCheckResult | null>) | undefined>(checkFn);
  const relaunchFnRef = useRef<(() => Promise<void>) | undefined>(relaunchFn);

  checkFnRef.current = checkFn;
  relaunchFnRef.current = relaunchFn;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      closeUpdateSafely(pendingUpdateRef.current);
      pendingUpdateRef.current = null;
    };
  }, []);

  const checkForUpdates = useCallback(async (checkOptions?: { silent?: boolean }) => {
    const silent = checkOptions?.silent === true;
    if (isCheckingRef.current || isInstallingRef.current) {
      return;
    }

    isCheckingRef.current = true;
    if (!silent && isMountedRef.current) {
      setStatus('checking');
      setError(null);
    }

    try {
      const runner = checkFnRef.current ?? defaultCheckForUpdate;
      const result = await runner();
      if (!isMountedRef.current) {
        closeUpdateSafely(result);
        return;
      }

      if (result) {
        if (pendingUpdateRef.current && pendingUpdateRef.current !== result) {
          closeUpdateSafely(pendingUpdateRef.current);
        }
        pendingUpdateRef.current = result;
        setUpdateInfo({
          version: result.version,
          date: result.date,
          notes: result.body,
        });
        setProgress(0);
        setError(null);
        setStatus('available');
        return;
      }

      closeUpdateSafely(pendingUpdateRef.current);
      pendingUpdateRef.current = null;
      setUpdateInfo(null);
      setProgress(0);
      setError(null);
      setStatus(silent ? 'idle' : 'up-to-date');
    } catch (err) {
      if (!isMountedRef.current) {
        return;
      }
      if (silent) {
        // Stay completely quiet on background auto-check failures (offline, no release, non-Tauri).
        setError(null);
        setStatus((prev) => (prev === 'available' ? prev : 'idle'));
      } else {
        setError(toErrorMessage(err));
        setStatus('error');
      }
    } finally {
      isCheckingRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!autoCheckOnMount || typeof window === 'undefined') {
      return;
    }

    const timerId = window.setTimeout(() => {
      void checkForUpdates({ silent: true });
    }, delayMs);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [autoCheckOnMount, checkForUpdates, delayMs]);

  const installAndRelaunch = useCallback(async () => {
    const update = pendingUpdateRef.current;
    if (!update || isInstallingRef.current) {
      return;
    }

    isInstallingRef.current = true;
    if (isMountedRef.current) {
      setStatus('downloading');
      setProgress(0);
      setError(null);
    }

    let contentLength = 0;
    let downloadedBytes = 0;

    try {
      await update.downloadAndInstall((event) => {
        if (!isMountedRef.current) {
          return;
        }
        if (event.event === 'Started') {
          contentLength =
            typeof event.data.contentLength === 'number' && event.data.contentLength > 0
              ? event.data.contentLength
              : 0;
          downloadedBytes = 0;
          setProgress(0);
        } else if (event.event === 'Progress') {
          downloadedBytes += event.data.chunkLength;
          if (contentLength > 0) {
            const pct = Math.min(100, Math.round((downloadedBytes / contentLength) * 100));
            setProgress(pct);
          }
        } else if (event.event === 'Finished') {
          setProgress(100);
        }
      });

      if (isMountedRef.current) {
        setProgress(100);
        setStatus('ready');
      }

      const relaunchRunner = relaunchFnRef.current ?? defaultRelaunchApp;
      await relaunchRunner();
    } catch (err) {
      if (isMountedRef.current) {
        setError(toErrorMessage(err));
        setStatus('error');
      }
    } finally {
      isInstallingRef.current = false;
    }
  }, []);

  return {
    status,
    updateInfo,
    progress,
    error,
    checkForUpdates,
    installAndRelaunch,
  };
}
