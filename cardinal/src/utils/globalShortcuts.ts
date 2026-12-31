import { invoke } from '@tauri-apps/api/core';
import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import { getStorage } from './shared';

export const QUICK_LAUNCH_SHORTCUT = 'Command+Shift+Space';
export const QUICK_LAUNCH_SHORTCUT_STORAGE_KEY = 'velo.quickLaunchShortcut';

export type UpdateQuickLaunchShortcutResult = {
  ok: boolean;
  shortcut: string;
  error?: string;
};

let activeQuickLaunchShortcut: string | null = null;

const persistQuickLaunchShortcut = (shortcut: string): void => {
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

export function getStoredQuickLaunchShortcut(): string {
  const storage = getStorage();
  if (!storage) {
    return QUICK_LAUNCH_SHORTCUT;
  }
  try {
    const stored = storage.getItem(QUICK_LAUNCH_SHORTCUT_STORAGE_KEY)?.trim();
    return stored && stored.length > 0 ? stored : QUICK_LAUNCH_SHORTCUT;
  } catch {
    return QUICK_LAUNCH_SHORTCUT;
  }
}

const KEYCAP_MAP: Record<string, string> = {
  command: '⌘',
  cmd: '⌘',
  super: '⌘',
  meta: '⌘',
  commandorcontrol: '⌘',
  shift: '⇧',
  alt: '⌥',
  option: '⌥',
  control: '⌃',
  ctrl: '⌃',
  space: 'Space',
  spacebar: 'Space',
  enter: '⏎',
  return: '⏎',
  tab: '⇥',
  escape: 'Esc',
  esc: 'Esc',
  backspace: '⌫',
  backslash: '\\',
  slash: '/',
  minus: '-',
  equal: '=',
  bracketleft: '[',
  bracketright: ']',
  semicolon: ';',
  quote: "'",
  comma: ',',
  period: '.',
  backquote: '`',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
};

export function formatShortcutKeycaps(shortcut: string): string[] {
  const trimmed = shortcut.trim();
  if (!trimmed) {
    return [];
  }
  return trimmed
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const lower = part.toLowerCase();
      if (KEYCAP_MAP[lower]) {
        return KEYCAP_MAP[lower];
      }
      if (/^[a-z]$/i.test(part)) {
        return part.toUpperCase();
      }
      if (/^f([1-9]|1[0-2])$/i.test(part)) {
        return part.toUpperCase();
      }
      return part;
    });
}

const SUPPORTED_CODE_KEYS = new Set([
  'Space',
  'Backslash',
  'Slash',
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
  'Semicolon',
  'Quote',
  'Comma',
  'Period',
  'Backquote',
  'Tab',
  'Enter',
]);

const KEY_CHAR_TO_TAURI: Record<string, string> = {
  ' ': 'Space',
  Space: 'Space',
  Spacebar: 'Space',
  '\\': 'Backslash',
  '/': 'Slash',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  ';': 'Semicolon',
  "'": 'Quote',
  ',': 'Comma',
  '.': 'Period',
  '`': 'Backquote',
  Tab: 'Tab',
  Enter: 'Enter',
};

const MODIFIER_KEYS = new Set([
  'Meta',
  'MetaLeft',
  'MetaRight',
  'Control',
  'ControlLeft',
  'ControlRight',
  'Alt',
  'AltLeft',
  'AltRight',
  'Shift',
  'ShiftLeft',
  'ShiftRight',
  'OS',
  'OSLeft',
  'OSRight',
]);

const NON_PRINTING_MODIFIERS = new Set(['CapsLock', 'Fn', 'Dead', 'Process']);

export function isModifierOnlyKey(key: string): boolean {
  return MODIFIER_KEYS.has(key) || NON_PRINTING_MODIFIERS.has(key);
}

const resolveEventKey = (event: KeyboardEvent): string | null => {
  const code = event.code;
  if (code) {
    if (MODIFIER_KEYS.has(code)) {
      return null;
    }
    if (SUPPORTED_CODE_KEYS.has(code)) {
      return code;
    }
    const letterMatch = /^Key([A-Z])$/.exec(code);
    if (letterMatch) {
      return letterMatch[1];
    }
    const digitMatch = /^Digit([0-9])$/.exec(code);
    if (digitMatch) {
      return digitMatch[1];
    }
    if (/^F([1-9]|1[0-2])$/.test(code)) {
      return code;
    }
    return null;
  }

  const key = event.key;
  if (!key || MODIFIER_KEYS.has(key)) {
    return null;
  }
  if (KEY_CHAR_TO_TAURI[key]) {
    return KEY_CHAR_TO_TAURI[key];
  }
  if (/^[a-zA-Z]$/.test(key)) {
    return key.toUpperCase();
  }
  if (/^[0-9]$/.test(key)) {
    return key;
  }
  if (/^F([1-9]|1[0-2])$/i.test(key)) {
    return key.toUpperCase();
  }
  return null;
};

export function eventToTauriShortcut(event: KeyboardEvent): string | null {
  if (!event.metaKey && !event.ctrlKey && !event.altKey) {
    return null;
  }

  const key = resolveEventKey(event);
  if (!key) {
    return null;
  }

  const parts: string[] = [];
  if (event.metaKey) parts.push('Command');
  if (event.ctrlKey) parts.push('Control');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  parts.push(key);

  return parts.join('+');
}

const handleQuickLaunchEvent = (event: { state: string }): void => {
  if (event.state === 'Released') {
    void invoke('toggle_main_window');
  }
};

export async function initializeGlobalShortcuts(): Promise<void> {
  const target = getStoredQuickLaunchShortcut();
  try {
    await register(target, handleQuickLaunchEvent);
    activeQuickLaunchShortcut = target;
  } catch (error) {
    console.error('Failed to register global shortcuts', error);
  }
}

export async function updateQuickLaunchShortcut(
  nextShortcut: string,
): Promise<UpdateQuickLaunchShortcutResult> {
  const trimmed = nextShortcut.trim();
  const previousShortcut = activeQuickLaunchShortcut ?? getStoredQuickLaunchShortcut();

  if (!trimmed) {
    return {
      ok: false,
      shortcut: previousShortcut,
      error: 'Shortcut cannot be empty',
    };
  }

  if (activeQuickLaunchShortcut !== null && trimmed === activeQuickLaunchShortcut) {
    persistQuickLaunchShortcut(trimmed);
    return { ok: true, shortcut: trimmed };
  }

  try {
    await unregister(previousShortcut);
  } catch {
    // Ignore if the previous shortcut was not registered.
  }

  try {
    await register(trimmed, handleQuickLaunchEvent);
    activeQuickLaunchShortcut = trimmed;
    persistQuickLaunchShortcut(trimmed);
    return { ok: true, shortcut: trimmed };
  } catch (error) {
    try {
      await register(previousShortcut, handleQuickLaunchEvent);
      activeQuickLaunchShortcut = previousShortcut;
    } catch {
      activeQuickLaunchShortcut = null;
    }
    return {
      ok: false,
      shortcut: previousShortcut,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
