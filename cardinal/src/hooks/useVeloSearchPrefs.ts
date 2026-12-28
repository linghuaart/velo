import { useCallback, useState } from 'react';
import type { VeloSearchPreferences } from '../types/velo';
import {
  getStoredQuickLaunchShortcut,
  QUICK_LAUNCH_SHORTCUT,
  QUICK_LAUNCH_SHORTCUT_STORAGE_KEY,
} from '../utils/globalShortcuts';

export const VELO_SEARCH_PREFS_STORAGE_KEY = 'velo.searchPreferences';

export const DEFAULT_VELO_SEARCH_PREFS: VeloSearchPreferences = {
  pinyinEnabled: true,
  hideOnOpen: false,
  clearOnQuickLaunch: false,
  preferredEditor: '',
  quickLaunchShortcut: QUICK_LAUNCH_SHORTCUT,
  smartRankingEnabled: true,
  quickHomeEnabled: true,
  cleanModeEnabled: true,
  launchInLauncherMode: false,
};

const getStorage = (): Storage | null => {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

const readStoredPrefs = (): VeloSearchPreferences => {
  const storage = getStorage();
  if (!storage) {
    return { ...DEFAULT_VELO_SEARCH_PREFS };
  }

  let parsed: Record<string, unknown> = {};
  try {
    const raw = storage.getItem(VELO_SEARCH_PREFS_STORAGE_KEY);
    if (raw) {
      const candidate: unknown = JSON.parse(raw);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    }
  } catch {
    parsed = {};
  }

  let shortcutFromKey = '';
  try {
    shortcutFromKey = storage.getItem(QUICK_LAUNCH_SHORTCUT_STORAGE_KEY)?.trim() ?? '';
  } catch {
    shortcutFromKey = '';
  }

  const shortcutFromPrefs =
    typeof parsed.quickLaunchShortcut === 'string' ? parsed.quickLaunchShortcut.trim() : '';

  const quickLaunchShortcut =
    shortcutFromKey || shortcutFromPrefs || getStoredQuickLaunchShortcut();

  return {
    pinyinEnabled:
      typeof parsed.pinyinEnabled === 'boolean'
        ? parsed.pinyinEnabled
        : DEFAULT_VELO_SEARCH_PREFS.pinyinEnabled,
    hideOnOpen:
      typeof parsed.hideOnOpen === 'boolean'
        ? parsed.hideOnOpen
        : DEFAULT_VELO_SEARCH_PREFS.hideOnOpen,
    clearOnQuickLaunch:
      typeof parsed.clearOnQuickLaunch === 'boolean'
        ? parsed.clearOnQuickLaunch
        : DEFAULT_VELO_SEARCH_PREFS.clearOnQuickLaunch,
    preferredEditor:
      typeof parsed.preferredEditor === 'string'
        ? parsed.preferredEditor
        : DEFAULT_VELO_SEARCH_PREFS.preferredEditor,
    quickLaunchShortcut,
    smartRankingEnabled:
      typeof parsed.smartRankingEnabled === 'boolean'
        ? parsed.smartRankingEnabled
        : DEFAULT_VELO_SEARCH_PREFS.smartRankingEnabled,
    quickHomeEnabled:
      typeof parsed.quickHomeEnabled === 'boolean'
        ? parsed.quickHomeEnabled
        : DEFAULT_VELO_SEARCH_PREFS.quickHomeEnabled,
    cleanModeEnabled:
      typeof parsed.cleanModeEnabled === 'boolean'
        ? parsed.cleanModeEnabled
        : DEFAULT_VELO_SEARCH_PREFS.cleanModeEnabled,
    launchInLauncherMode:
      typeof parsed.launchInLauncherMode === 'boolean'
        ? parsed.launchInLauncherMode
        : DEFAULT_VELO_SEARCH_PREFS.launchInLauncherMode,
  };
};

const persistPrefs = (prefs: VeloSearchPreferences): void => {
  const storage = getStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(VELO_SEARCH_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage failures.
  }
};

const persistQuickLaunchKey = (shortcut: string): void => {
  const storage = getStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(QUICK_LAUNCH_SHORTCUT_STORAGE_KEY, shortcut);
  } catch {
    // Ignore storage failures.
  }
};

export type UseVeloSearchPrefsResult = {
  prefs: VeloSearchPreferences;
  setPinyinEnabled: (enabled: boolean) => void;
  setHideOnOpen: (enabled: boolean) => void;
  setClearOnQuickLaunch: (enabled: boolean) => void;
  setPreferredEditor: (editorId: string) => void;
  setQuickLaunchShortcut: (shortcut: string) => void;
  setSmartRankingEnabled: (enabled: boolean) => void;
  setQuickHomeEnabled: (enabled: boolean) => void;
  setCleanModeEnabled: (enabled: boolean) => void;
  setLaunchInLauncherMode: (enabled: boolean) => void;
  resetSearchPrefs: () => void;
  defaults: VeloSearchPreferences;
};

export function useVeloSearchPrefs(): UseVeloSearchPrefsResult {
  const [prefs, setPrefs] = useState<VeloSearchPreferences>(() => readStoredPrefs());

  const updatePref = useCallback(
    <K extends keyof VeloSearchPreferences>(key: K, value: VeloSearchPreferences[K]) => {
      setPrefs((prev) => {
        const next: VeloSearchPreferences = { ...prev, [key]: value };
        persistPrefs(next);
        return next;
      });
    },
    [],
  );

  const setPinyinEnabled = useCallback(
    (enabled: boolean) => updatePref('pinyinEnabled', enabled),
    [updatePref],
  );

  const setHideOnOpen = useCallback(
    (enabled: boolean) => updatePref('hideOnOpen', enabled),
    [updatePref],
  );

  const setClearOnQuickLaunch = useCallback(
    (enabled: boolean) => updatePref('clearOnQuickLaunch', enabled),
    [updatePref],
  );

  const setPreferredEditor = useCallback(
    (editorId: string) => updatePref('preferredEditor', editorId),
    [updatePref],
  );

  const setQuickLaunchShortcut = useCallback((shortcut: string) => {
    const normalized = shortcut.trim() || QUICK_LAUNCH_SHORTCUT;
    persistQuickLaunchKey(normalized);
    setPrefs((prev) => {
      const next: VeloSearchPreferences = { ...prev, quickLaunchShortcut: normalized };
      persistPrefs(next);
      return next;
    });
  }, []);

  const setSmartRankingEnabled = useCallback(
    (enabled: boolean) => updatePref('smartRankingEnabled', enabled),
    [updatePref],
  );

  const setQuickHomeEnabled = useCallback(
    (enabled: boolean) => updatePref('quickHomeEnabled', enabled),
    [updatePref],
  );

  const setCleanModeEnabled = useCallback(
    (enabled: boolean) => updatePref('cleanModeEnabled', enabled),
    [updatePref],
  );

  const setLaunchInLauncherMode = useCallback(
    (enabled: boolean) => updatePref('launchInLauncherMode', enabled),
    [updatePref],
  );

  const resetSearchPrefs = useCallback(() => {
    const next: VeloSearchPreferences = { ...DEFAULT_VELO_SEARCH_PREFS };
    persistPrefs(next);
    persistQuickLaunchKey(next.quickLaunchShortcut);
    setPrefs(next);
  }, []);

  return {
    prefs,
    setPinyinEnabled,
    setHideOnOpen,
    setClearOnQuickLaunch,
    setPreferredEditor,
    setQuickLaunchShortcut,
    setSmartRankingEnabled,
    setQuickHomeEnabled,
    setCleanModeEnabled,
    setLaunchInLauncherMode,
    resetSearchPrefs,
    defaults: DEFAULT_VELO_SEARCH_PREFS,
  };
}
