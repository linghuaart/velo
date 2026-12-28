import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_VELO_SEARCH_PREFS,
  useVeloSearchPrefs,
  VELO_SEARCH_PREFS_STORAGE_KEY,
} from '../useVeloSearchPrefs';
import {
  eventToTauriShortcut,
  formatShortcutKeycaps,
  getStoredQuickLaunchShortcut,
  QUICK_LAUNCH_SHORTCUT,
  QUICK_LAUNCH_SHORTCUT_STORAGE_KEY,
} from '../../utils/globalShortcuts';

const makeKeyEvent = (init: Partial<KeyboardEvent>): KeyboardEvent =>
  ({
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    code: '',
    key: '',
    ...init,
  }) as KeyboardEvent;

describe('useVeloSearchPrefs', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  it('returns default preferences when storage is empty', () => {
    const { result } = renderHook(() => useVeloSearchPrefs());

    expect(result.current.prefs).toEqual(DEFAULT_VELO_SEARCH_PREFS);
    expect(result.current.defaults).toEqual(DEFAULT_VELO_SEARCH_PREFS);
    expect(result.current.prefs.pinyinEnabled).toBe(true);
    expect(result.current.prefs.hideOnOpen).toBe(false);
    expect(result.current.prefs.clearOnQuickLaunch).toBe(false);
    expect(result.current.prefs.preferredEditor).toBe('');
    expect(result.current.prefs.quickLaunchShortcut).toBe(QUICK_LAUNCH_SHORTCUT);
    expect(result.current.prefs.smartRankingEnabled).toBe(true);
    expect(result.current.prefs.quickHomeEnabled).toBe(true);
    expect(result.current.prefs.cleanModeEnabled).toBe(true);
    expect(result.current.prefs.launchInLauncherMode).toBe(false);
  });

  it('persists updated preferences to localStorage', () => {
    const { result } = renderHook(() => useVeloSearchPrefs());

    act(() => {
      result.current.setPinyinEnabled(false);
      result.current.setHideOnOpen(true);
      result.current.setClearOnQuickLaunch(true);
      result.current.setPreferredEditor('cursor');
      result.current.setQuickLaunchShortcut('Alt+Space');
      result.current.setSmartRankingEnabled(false);
      result.current.setQuickHomeEnabled(false);
      result.current.setCleanModeEnabled(false);
      result.current.setLaunchInLauncherMode(true);
    });

    expect(result.current.prefs).toEqual({
      pinyinEnabled: false,
      hideOnOpen: true,
      clearOnQuickLaunch: true,
      preferredEditor: 'cursor',
      quickLaunchShortcut: 'Alt+Space',
      smartRankingEnabled: false,
      quickHomeEnabled: false,
      cleanModeEnabled: false,
      launchInLauncherMode: true,
    });

    const stored = JSON.parse(
      window.localStorage.getItem(VELO_SEARCH_PREFS_STORAGE_KEY) ?? '{}',
    );
    expect(stored).toEqual(result.current.prefs);
    expect(window.localStorage.getItem(QUICK_LAUNCH_SHORTCUT_STORAGE_KEY)).toBe('Alt+Space');
    expect(getStoredQuickLaunchShortcut()).toBe('Alt+Space');

    const { result: rehydrated } = renderHook(() => useVeloSearchPrefs());
    expect(rehydrated.current.prefs).toEqual(result.current.prefs);
  });

  it('falls back gracefully on invalid JSON or bad field types', () => {
    window.localStorage.setItem(VELO_SEARCH_PREFS_STORAGE_KEY, '{not-valid-json');
    const { result: badJson } = renderHook(() => useVeloSearchPrefs());
    expect(badJson.current.prefs).toEqual(DEFAULT_VELO_SEARCH_PREFS);

    window.localStorage.setItem(
      VELO_SEARCH_PREFS_STORAGE_KEY,
      JSON.stringify({
        pinyinEnabled: 'yes',
        hideOnOpen: 1,
        clearOnQuickLaunch: true,
        preferredEditor: 42,
        quickLaunchShortcut: '   ',
      }),
    );
    const { result: badFields } = renderHook(() => useVeloSearchPrefs());
    expect(badFields.current.prefs).toEqual({
      ...DEFAULT_VELO_SEARCH_PREFS,
      clearOnQuickLaunch: true,
    });
  });

  it('preserves backwards compatibility with older saved prefs missing new keys', () => {
    window.localStorage.setItem(
      VELO_SEARCH_PREFS_STORAGE_KEY,
      JSON.stringify({
        pinyinEnabled: false,
        hideOnOpen: true,
        clearOnQuickLaunch: true,
        preferredEditor: 'zed',
        quickLaunchShortcut: 'Alt+Space',
        smartRankingEnabled: false,
        quickHomeEnabled: false,
      }),
    );

    const { result } = renderHook(() => useVeloSearchPrefs());
    expect(result.current.prefs.cleanModeEnabled).toBe(true);
    expect(result.current.prefs.launchInLauncherMode).toBe(false);
    expect(result.current.prefs.preferredEditor).toBe('zed');
    expect(result.current.prefs.smartRankingEnabled).toBe(false);
  });

  it('syncs quickLaunchShortcut from velo.quickLaunchShortcut storage key', () => {
    window.localStorage.setItem(QUICK_LAUNCH_SHORTCUT_STORAGE_KEY, 'Control+Option+K');
    const { result } = renderHook(() => useVeloSearchPrefs());
    expect(result.current.prefs.quickLaunchShortcut).toBe('Control+Option+K');
  });

  it('resets preferences and shortcut storage back to defaults', () => {
    const { result } = renderHook(() => useVeloSearchPrefs());

    act(() => {
      result.current.setPinyinEnabled(false);
      result.current.setHideOnOpen(true);
      result.current.setClearOnQuickLaunch(true);
      result.current.setPreferredEditor('vscode');
      result.current.setQuickLaunchShortcut('Alt+Space');
      result.current.setCleanModeEnabled(false);
      result.current.setLaunchInLauncherMode(true);
    });

    act(() => {
      result.current.resetSearchPrefs();
    });

    expect(result.current.prefs).toEqual(DEFAULT_VELO_SEARCH_PREFS);
    expect(window.localStorage.getItem(QUICK_LAUNCH_SHORTCUT_STORAGE_KEY)).toBe(
      QUICK_LAUNCH_SHORTCUT,
    );
    expect(
      JSON.parse(window.localStorage.getItem(VELO_SEARCH_PREFS_STORAGE_KEY) ?? '{}'),
    ).toEqual(DEFAULT_VELO_SEARCH_PREFS);
  });
});

describe('globalShortcuts helpers', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('formats shortcut keycaps for macOS display', () => {
    expect(formatShortcutKeycaps('Command+Shift+Space')).toEqual(['⌘', '⇧', 'Space']);
    expect(formatShortcutKeycaps('Alt+Space')).toEqual(['⌥', 'Space']);
    expect(formatShortcutKeycaps('Control+Option+K')).toEqual(['⌃', '⌥', 'K']);
    expect(formatShortcutKeycaps('Cmd+Alt+Slash')).toEqual(['⌘', '⌥', '/']);
    expect(formatShortcutKeycaps('')).toEqual([]);
  });

  it('converts valid keyboard events to Tauri accelerator strings', () => {
    expect(
      eventToTauriShortcut(makeKeyEvent({ metaKey: true, shiftKey: true, code: 'Space' })),
    ).toBe('Command+Shift+Space');
    expect(eventToTauriShortcut(makeKeyEvent({ altKey: true, code: 'Space' }))).toBe('Alt+Space');
    expect(
      eventToTauriShortcut(makeKeyEvent({ metaKey: true, altKey: true, code: 'KeyF' })),
    ).toBe('Command+Alt+F');
    expect(eventToTauriShortcut(makeKeyEvent({ ctrlKey: true, code: 'Digit5' }))).toBe(
      'Control+5',
    );
    expect(eventToTauriShortcut(makeKeyEvent({ metaKey: true, code: 'F12' }))).toBe('Command+F12');
    expect(eventToTauriShortcut(makeKeyEvent({ metaKey: true, code: 'Backslash' }))).toBe(
      'Command+Backslash',
    );
    expect(eventToTauriShortcut(makeKeyEvent({ metaKey: true, key: 'k' }))).toBe('Command+K');
  });

  it('returns null for modifier-only, unmodified, shift-only, or unsupported keys', () => {
    expect(eventToTauriShortcut(makeKeyEvent({ metaKey: true, code: 'MetaLeft' }))).toBeNull();
    expect(eventToTauriShortcut(makeKeyEvent({ shiftKey: true, code: 'KeyK' }))).toBeNull();
    expect(eventToTauriShortcut(makeKeyEvent({ code: 'Space' }))).toBeNull();
    expect(eventToTauriShortcut(makeKeyEvent({ metaKey: true, code: 'Escape' }))).toBeNull();
    expect(eventToTauriShortcut(makeKeyEvent({ altKey: true, code: 'ArrowUp' }))).toBeNull();
  });
});
