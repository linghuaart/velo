import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  checkFullDiskAccessPermission,
  requestFullDiskAccessPermission as requestNativeFullDiskAccessPermission,
} from 'tauri-plugin-macos-permissions-api';

export type FullDiskAccessStatus = 'granted' | 'denied';

export const FDA_SKIPPED_PERSONAL_STORAGE_KEY = 'velo.fdaSkippedPersonal';
export const FDA_POLL_INTERVAL_MS = 1800;

type UseFullDiskAccessPermissionResult = {
  status: FullDiskAccessStatus;
  isChecking: boolean;
  requestPermission: () => Promise<void>;
  skippedForPersonalMode: boolean;
  skipToPersonalMode: () => void;
  reopenPermissionGuide: () => void;
};

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null;
    }
    return window.localStorage;
  } catch {
    return null;
  }
}

function loadSkippedForPersonalMode(): boolean {
  // Zero-wall first launch: always enter personal mode by default; the FDA guide
  // only opens when the user explicitly clicks the banner CTA (reopenPermissionGuide).
  return true;
}

function persistSkippedForPersonalMode(skipped: boolean): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (skipped) {
      storage.setItem(FDA_SKIPPED_PERSONAL_STORAGE_KEY, 'true');
    } else {
      storage.removeItem(FDA_SKIPPED_PERSONAL_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage or quota errors gracefully.
  }
}

// Centralise macOS Full Disk Access state so App.tsx stays focused on UI concerns.
export function useFullDiskAccessPermission(): UseFullDiskAccessPermissionResult {
  const [status, setStatus] = useState<FullDiskAccessStatus>('granted');
  const [isChecking, setIsChecking] = useState(true);
  const [skippedForPersonalMode, setSkippedForPersonalMode] = useState<boolean>(
    loadSkippedForPersonalMode,
  );
  const hasLoggedPermissionStatusRef = useRef(false);
  const isMountedRef = useRef(true);
  const isSilentPollingRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refreshStatus = useCallback(async () => {
    setIsChecking(true);
    try {
      const authorized = await checkFullDiskAccessPermission();
      if (!hasLoggedPermissionStatusRef.current) {
        console.log('Full Disk Access granted:', authorized);
        hasLoggedPermissionStatusRef.current = true;
      }
      if (!isMountedRef.current) return;
      setStatus(authorized ? 'granted' : 'denied');
      if (authorized) {
        setSkippedForPersonalMode(false);
        persistSkippedForPersonalMode(false);
      }
    } catch (error) {
      console.error('Failed to check full disk access permission', error);
      if (isMountedRef.current) {
        setStatus('denied');
      }
    } finally {
      if (isMountedRef.current) {
        setIsChecking(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const checkSilently = useCallback(async () => {
    if (isSilentPollingRef.current) {
      return false;
    }
    isSilentPollingRef.current = true;
    try {
      const authorized = await checkFullDiskAccessPermission();
      if (isMountedRef.current && authorized) {
        setStatus('granted');
        setSkippedForPersonalMode(false);
        persistSkippedForPersonalMode(false);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      isSilentPollingRef.current = false;
    }
  }, []);

  // Silently auto-poll while FDA is denied and user hasn't skipped into personal mode.
  useEffect(() => {
    if (isChecking || status !== 'denied' || skippedForPersonalMode) {
      return;
    }

    const intervalId = window.setInterval(() => {
      void checkSilently();
    }, FDA_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [checkSilently, isChecking, skippedForPersonalMode, status]);

  // Listen for FDA grant events broadcast by the floating guide window.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    try {
      const maybePromise = listen('fda_permission_granted', () => {
        if (!isMountedRef.current) return;
        setStatus('granted');
        setSkippedForPersonalMode(false);
        persistSkippedForPersonalMode(false);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        void maybePromise
          .then((fn) => {
            if (disposed) {
              fn();
            } else {
              unlisten = fn;
            }
          })
          .catch(() => {
            // Ignore non-Tauri / test environment listener failures.
          });
      }
    } catch {
      // Ignore non-Tauri / test environment listener failures.
    }

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Also re-check silently whenever the window regains focus (including in personal mode),
  // so granting FDA in System Settings auto-dismisses the guide and upgrades indexing.
  useEffect(() => {
    if (typeof window === 'undefined' || isChecking || status !== 'denied') {
      return;
    }
    const handleFocus = () => {
      void checkSilently();
    };
    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [checkSilently, isChecking, status]);

  const requestPermission = useCallback(async () => {
    try {
      try {
        // Fix macOS 26/27 System Settings failing to jump straight to Full Disk Access.
        await invoke('open_full_disk_access_settings');
      } catch {
        await requestNativeFullDiskAccessPermission();
      }
    } finally {
      await refreshStatus();
    }
  }, [refreshStatus]);

  const skipToPersonalMode = useCallback(() => {
    setSkippedForPersonalMode(true);
    persistSkippedForPersonalMode(true);
  }, []);

  const reopenPermissionGuide = useCallback(() => {
    void checkSilently().then(async (authorized) => {
      if (authorized || !isMountedRef.current) {
        return;
      }
      try {
        await invoke('open_fda_guide_window');
        void Promise.resolve(invoke('open_full_disk_access_settings')).catch(() =>
          Promise.resolve(requestNativeFullDiskAccessPermission()).catch(() => {}),
        );
      } catch {
        if (isMountedRef.current) {
          setSkippedForPersonalMode(false);
          persistSkippedForPersonalMode(false);
        }
      }
    });
  }, [checkSilently]);

  return {
    status,
    isChecking,
    requestPermission,
    skippedForPersonalMode,
    skipToPersonalMode,
    reopenPermissionGuide,
  };
}
