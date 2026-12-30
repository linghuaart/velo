import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { getWatchRootValidation, isPathInputValid } from '../utils/watchRoot';
import ThemeSwitcher from './ThemeSwitcher';
import LanguageSwitcher from './LanguageSwitcher';
import { AiSettingsSection, type AiSettingsSectionProps } from './AiSettingsSection';
import type { ViewMode } from '../types/velo';
import type { UpdateInfo, UpdaterStatus } from '../hooks/useUpdater';
import authorAvatarImg from '../assets/author-avatar.webp';
import donateAlipayImg from '../assets/donate-alipay.png';
import contactWhatsappImg from '../assets/contact-whatsapp.webp';

export type PreferencesOverlayProps = {
  open: boolean;
  onClose: () => void;
  sortThreshold: number;
  defaultSortThreshold: number;
  onSortThresholdChange: (value: number) => void;
  trayIconEnabled: boolean;
  onTrayIconEnabledChange: (enabled: boolean) => void;
  watchRoot: string;
  defaultWatchRoot: string;
  onWatchConfigChange: (next: {
    watchRoot: string;
    ignorePaths: string[];
    includePaths: string[];
  }) => void;
  ignorePaths: string[];
  defaultIgnorePaths: string[];
  includePaths: string[];
  defaultIncludePaths: string[];
  onReset: () => void;
  themeResetToken: number;
  // Optional new props:
  pinyinEnabled?: boolean;
  onPinyinEnabledChange?: (enabled: boolean) => void;
  hideOnOpen?: boolean;
  onHideOnOpenChange?: (enabled: boolean) => void;
  clearOnQuickLaunch?: boolean;
  onClearOnQuickLaunchChange?: (enabled: boolean) => void;
  preferredEditor?: string;
  onPreferredEditorChange?: (editorId: string) => void;
  availableEditors?: readonly { id: string; name: string; kind: 'editor' | 'terminal' }[];
  layoutMode?: 'workbench' | 'launcher';
  onLayoutModeChange?: (mode: 'workbench' | 'launcher') => void;
  launchInLauncherMode?: boolean;
  onLaunchInLauncherModeChange?: (enabled: boolean) => void;
  cleanModeEnabled?: boolean;
  onCleanModeEnabledChange?: (enabled: boolean) => void;
  viewMode?: ViewMode;
  onViewModeChange?: (mode: ViewMode) => void;
  quickLaunchShortcut?: string;
  defaultQuickLaunchShortcut?: string;
  onQuickLaunchShortcutChange?: (
    shortcut: string,
  ) => Promise<{ ok: boolean; shortcut: string; error?: string }>;
  scannedFiles?: number;
  lifecycleState?: string;
  onRequestRescan?: () => void;
  onTrySyntaxExample?: (query: string) => void;
  smartRankingEnabled?: boolean;
  onSmartRankingEnabledChange?: (enabled: boolean) => void;
  quickHomeEnabled?: boolean;
  onQuickHomeEnabledChange?: (enabled: boolean) => void;
  cacheInfo?: {
    dbPath: string;
    dbExists: boolean;
    dbSizeBytes: number;
    lastModified: number | null;
  } | null;
  onRefreshCacheInfo?: () => void;
  onColdRebuildCache?: () => Promise<void> | void;
  updaterStatus?: UpdaterStatus;
  updaterInfo?: UpdateInfo | null;
  updaterProgress?: number;
  updaterError?: string | null;
  onCheckForUpdates?: () => Promise<void> | void;
  onInstallUpdate?: () => Promise<void> | void;
  aiSectionProps?: AiSettingsSectionProps;
  initialSection?: PreferencesSectionId;
  fullDiskAccessStatus?: 'granted' | 'denied';
  onOpenFullDiskAccessGuide?: () => void;
};

export type PreferencesSectionId = 'general' | 'search' | 'indexing' | 'ai' | 'shortcuts' | 'about';
type SectionId = PreferencesSectionId;

type ShortcutFeedback = {
  kind: 'success' | 'error';
  message: string;
} | null;

const SECTION_ORDER: readonly SectionId[] = [
  'general',
  'search',
  'indexing',
  'ai',
  'shortcuts',
  'about',
];
const AUTHOR_X_URL = 'https://x.com/waterxig';
const AUTHOR_GITHUB_URL = 'https://github.com/linghuaart';
const UPSTREAM_CARDINAL_URL = 'https://github.com/cardisoft/cardinal';
const CURRENT_APP_VERSION = 'v2.0.0';
const SORT_LIMIT_PRESETS: readonly number[] = [5000, 20000, 50000, 100000];
const IGNORE_PATH_PRESETS: readonly string[] = [
  '~/Library/Caches',
  '~/Library/CloudStorage',
  '~/Library/Logs',
  '/Volumes',
  '~/.Trash',
];

const QUICK_ROOT_PRESETS: readonly { path: string; labelKey: string }[] = [
  { path: '/', labelKey: 'velo.preferences.indexing.rootAllDisk' },
  { path: '~', labelKey: 'velo.preferences.indexing.rootHome' },
];

const SHORTCUT_CHEAT_SHEET: readonly { keys: readonly string[]; labelKey: string }[] = [
  { keys: ['⌘', 'K'], labelKey: 'velo.preferences.shortcuts.items.commandPalette' },
  { keys: ['⌘', 'I'], labelKey: 'velo.preferences.shortcuts.items.preview' },
  { keys: ['⌘', '⇧', 'M'], labelKey: 'velo.preferences.shortcuts.items.toggleLayout' },
  { keys: ['Space'], labelKey: 'velo.preferences.shortcuts.items.quickLook' },
  { keys: ['⌘', 'R'], labelKey: 'velo.preferences.shortcuts.items.revealFinder' },
  { keys: ['⌘', 'O'], labelKey: 'velo.preferences.shortcuts.items.openItem' },
  { keys: ['⌘', 'C'], labelKey: 'velo.preferences.shortcuts.items.copyFile' },
  { keys: ['⌘', '⇧', 'C'], labelKey: 'velo.preferences.shortcuts.items.copyPath' },
  { keys: ['⌘', 'F'], labelKey: 'velo.preferences.shortcuts.items.focusSearch' },
];

const SYNTAX_EXAMPLES: readonly { query: string; labelKey: string }[] = [
  { query: '*.pdf size:>10MB', labelKey: 'velo.preferences.shortcuts.syntax.pdfLarge' },
  { query: 'dm:today', labelKey: 'velo.preferences.shortcuts.syntax.modifiedToday' },
  { query: 'in:~/Desktop', labelKey: 'velo.preferences.shortcuts.syntax.inDesktop' },
  { query: 'tag:Work', labelKey: 'velo.preferences.shortcuts.syntax.tagWork' },
  { query: 'content:"TODO"', labelKey: 'velo.preferences.shortcuts.syntax.contentTodo' },
  { query: 'ht', labelKey: 'velo.preferences.shortcuts.syntax.pinyinSample' },
];

const MODIFIER_ONLY_KEYS = new Set([
  'Meta',
  'Control',
  'Alt',
  'Shift',
  'CapsLock',
  'Fn',
  'Dead',
  'Process',
]);

const CODE_TO_SHORTCUT_KEY: Record<string, string> = {
  Space: 'Space',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
};

function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function formatShortcutKeycaps(shortcut: string): string[] {
  const parts = shortcut
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  return parts.map((part) => {
    const normalized = part.toLowerCase();
    if (normalized === 'command' || normalized === 'cmd' || normalized === 'super' || normalized === 'commandorcontrol') {
      return '⌘';
    }
    if (normalized === 'shift') return '⇧';
    if (normalized === 'alt' || normalized === 'option') return '⌥';
    if (normalized === 'control' || normalized === 'ctrl') return '⌃';
    if (normalized === 'space') return 'Space';
    if (normalized === 'up' || normalized === 'arrowup') return '↑';
    if (normalized === 'down' || normalized === 'arrowdown') return '↓';
    if (normalized === 'left' || normalized === 'arrowleft') return '←';
    if (normalized === 'right' || normalized === 'arrowright') return '→';
    if (normalized === 'enter' || normalized === 'return') return '↩';
    return part.length === 1 ? part.toUpperCase() : part;
  });
}

function eventToTauriShortcut(event: KeyboardEvent): { ok: true; shortcut: string } | { ok: false; reason: 'ignore' | 'needModifier' } {
  if (MODIFIER_ONLY_KEYS.has(event.key)) {
    return { ok: false, reason: 'ignore' };
  }

  const hasPrimaryModifier = event.metaKey || event.ctrlKey || event.altKey;
  if (!hasPrimaryModifier) {
    return { ok: false, reason: 'needModifier' };
  }

  let keyName = CODE_TO_SHORTCUT_KEY[event.code];
  if (!keyName) {
    if (event.code.startsWith('Key') && event.code.length === 4) {
      keyName = event.code.slice(3).toUpperCase();
    } else if (event.code.startsWith('Digit') && event.code.length === 6) {
      keyName = event.code.slice(5);
    } else if (/^F([1-9]|1[0-2])$/.test(event.code)) {
      keyName = event.code;
    } else if (event.key === ' ') {
      keyName = 'Space';
    } else if (event.key.length === 1) {
      keyName = event.key.toUpperCase();
    } else {
      return { ok: false, reason: 'ignore' };
    }
  }

  const modifiers: string[] = [];
  if (event.metaKey) modifiers.push('Command');
  if (event.ctrlKey) modifiers.push('Control');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');

  return { ok: true, shortcut: [...modifiers, keyName].join('+') };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

function formatCacheTimestamp(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '—';
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function openExternalUrl(url: string): Promise<void> {
  try {
    const opener = await import('@tauri-apps/plugin-opener');
    if (typeof opener.openUrl === 'function') {
      await opener.openUrl(url);
      return;
    }
  } catch {
    // Fall through to browser fallback outside Tauri runtime.
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

function VeloBrandMark({ size = 48 }: { size?: number }): React.JSX.Element {
  const uid = useId().replace(/:/g, '');
  const bgId = `veloMarkBg-${uid}`;
  const silverId = `veloMarkSilver-${uid}`;
  const titaniumId = `veloMarkTitanium-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className="velo-brand-mark"
    >
      <defs>
        <linearGradient id={bgId} x1="10" y1="4" x2="54" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#262930" />
          <stop offset="52%" stopColor="#16181d" />
          <stop offset="100%" stopColor="#0c0d10" />
        </linearGradient>
        <linearGradient id={silverId} x1="16" y1="16" x2="36" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="65%" stopColor="#d4d7de" />
          <stop offset="100%" stopColor="#9aa1ad" />
        </linearGradient>
        <linearGradient id={titaniumId} x1="48" y1="16" x2="30" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#e4e7ec" />
          <stop offset="100%" stopColor="#7a828f" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="14" fill={`url(#${bgId})`} />
      <rect
        x="2.75"
        y="2.75"
        width="58.5"
        height="58.5"
        rx="13.25"
        stroke="rgba(255,255,255,0.16)"
        strokeWidth="1.5"
      />
      <circle cx="32" cy="31" r="18" stroke="rgba(255,255,255,0.09)" strokeWidth="1" />
      <path
        d="M17.5 18.5h6.6l8.9 20.6-3.3 7.4L17.5 18.5Z"
        fill={`url(#${silverId})`}
      />
      <path
        d="M46.5 18.5h-6.6L31 39.1l3.3 7.4L46.5 18.5Z"
        fill={`url(#${titaniumId})`}
        fillOpacity="0.92"
      />
      <circle cx="32" cy="21" r="3.4" fill="var(--velo-spark, #ff5a36)" />
    </svg>
  );
}

function DonateQrFrame({
  src,
  alt,
  pendingLabel,
  onZoom,
  zoomLabel,
  variant = 'default',
}: {
  src?: string;
  alt: string;
  pendingLabel: string;
  onZoom?: () => void;
  zoomLabel?: string;
  variant?: 'default' | 'white';
}): React.JSX.Element {
  const [imgFailed, setImgFailed] = useState<boolean>(false);

  useEffect(() => {
    setImgFailed(false);
  }, [src]);

  if (src && !imgFailed) {
    const className = `velo-donate-qr${variant === 'white' ? ' velo-donate-qr--white' : ''}${
      onZoom ? ' is-zoomable' : ''
    }`;
    if (onZoom) {
      return (
        <button
          type="button"
          className={className}
          onClick={onZoom}
          title={zoomLabel || alt}
          aria-label={zoomLabel || alt}
        >
          <img
            src={src}
            alt={alt}
            className="velo-donate-qr__img"
            onError={() => setImgFailed(true)}
          />
        </button>
      );
    }
    return (
      <div className={className}>
        <img
          src={src}
          alt={alt}
          className="velo-donate-qr__img"
          onError={() => setImgFailed(true)}
        />
      </div>
    );
  }

  return (
    <div className="velo-donate-qr velo-donate-qr--placeholder" aria-label={pendingLabel}>
      <span className="velo-donate-qr__pending">{pendingLabel}</span>
    </div>
  );
}

function SectionIcon({ id }: { id: SectionId }): React.JSX.Element {
  switch (id) {
    case 'general':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1" />
        </svg>
      );
    case 'search':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.5" />
          <path d="M10.4 10.4L14 14" />
        </svg>
      );
    case 'indexing':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.3 1.5h5.1A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
        </svg>
      );
    case 'ai':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.2l1.35 3.65L13 7.2l-3.65 1.35L8 12.2l-1.35-3.65L3 7.2l3.65-1.35L8 2.2z" />
          <path d="M12.6 11.2l.45 1.15 1.15.45-1.15.45-.45 1.15-.45-1.15-1.15-.45 1.15-.45.45-1.15z" />
        </svg>
      );
    case 'shortcuts':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1.5" y="3.5" width="13" height="9" rx="2" />
          <path d="M4.2 6.8h1M7.5 6.8h1M10.8 6.8h1M4.6 9.8h6.8" />
        </svg>
      );
    case 'about':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 13.4s-5-3-5-6.6A2.9 2.9 0 0 1 8 4.9a2.9 2.9 0 0 1 5 1.9c0 3.6-5 6.6-5 6.6Z" />
        </svg>
      );
  }
}

export function PreferencesOverlay({
  open,
  onClose,
  sortThreshold,
  defaultSortThreshold,
  onSortThresholdChange,
  trayIconEnabled,
  onTrayIconEnabledChange,
  watchRoot,
  defaultWatchRoot,
  onWatchConfigChange,
  ignorePaths,
  defaultIgnorePaths,
  includePaths,
  defaultIncludePaths,
  onReset,
  themeResetToken,
  pinyinEnabled = true,
  onPinyinEnabledChange,
  hideOnOpen = false,
  onHideOnOpenChange,
  clearOnQuickLaunch = false,
  onClearOnQuickLaunchChange,
  preferredEditor = '',
  onPreferredEditorChange,
  availableEditors = [],
  layoutMode = 'workbench',
  onLayoutModeChange,
  launchInLauncherMode = false,
  onLaunchInLauncherModeChange,
  cleanModeEnabled = true,
  onCleanModeEnabledChange,
  viewMode = 'list',
  onViewModeChange,
  quickLaunchShortcut = 'Command+Shift+Space',
  defaultQuickLaunchShortcut = 'Command+Shift+Space',
  onQuickLaunchShortcutChange,
  scannedFiles,
  lifecycleState,
  onRequestRescan,
  onTrySyntaxExample,
  smartRankingEnabled = true,
  onSmartRankingEnabledChange,
  quickHomeEnabled = true,
  onQuickHomeEnabledChange,
  cacheInfo = null,
  onRefreshCacheInfo,
  onColdRebuildCache,
  updaterStatus = 'idle',
  updaterInfo = null,
  updaterProgress = 0,
  updaterError = null,
  onCheckForUpdates,
  onInstallUpdate,
  aiSectionProps,
  initialSection,
  fullDiskAccessStatus,
  onOpenFullDiskAccessGuide,
}: PreferencesOverlayProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const [thresholdInput, setThresholdInput] = useState<string>(() => sortThreshold.toString());
  const [watchRootInput, setWatchRootInput] = useState<string>(() => watchRoot);
  const [ignorePathsInput, setIgnorePathsInput] = useState<string>(() => ignorePaths.join('\n'));
  const [includePathsInput, setIncludePathsInput] = useState<string>(() => includePaths.join('\n'));
  const [activeSection, setActiveSection] = useState<SectionId>('general');
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [isRecordingShortcut, setIsRecordingShortcut] = useState<boolean>(false);
  const [isSavingShortcut, setIsSavingShortcut] = useState<boolean>(false);
  const [shortcutFeedback, setShortcutFeedback] = useState<ShortcutFeedback>(null);
  const [confirmingColdRebuild, setConfirmingColdRebuild] = useState<boolean>(false);
  const [isColdRebuilding, setIsColdRebuilding] = useState<boolean>(false);
  const [coldRebuildError, setColdRebuildError] = useState<string | null>(null);
  const [coldRebuildFeedback, setColdRebuildFeedback] = useState<string | null>(null);
  const [zoomedQr, setZoomedQr] = useState<{ src: string; title: string; hint: string } | null>(
    null,
  );
  const prevLifecycleStateRef = useRef<string | undefined>(lifecycleState);

  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Record<SectionId, HTMLElement | null>>({
    general: null,
    search: null,
    indexing: null,
    ai: null,
    shortcuts: null,
    about: null,
  });
  const isManualScrollRef = useRef<boolean>(false);
  const manualScrollTimerRef = useRef<number | null>(null);
  const onRefreshCacheInfoRef = useRef<(() => void) | undefined>(onRefreshCacheInfo);
  onRefreshCacheInfoRef.current = onRefreshCacheInfo;

  const editorOptions = useMemo(
    () => availableEditors.filter((item) => item.kind === 'editor'),
    [availableEditors],
  );

  const submitShortcut = useCallback(
    async (shortcut: string) => {
      if (!onQuickLaunchShortcutChange) {
        return;
      }
      setIsSavingShortcut(true);
      setShortcutFeedback(null);
      try {
        const result = await onQuickLaunchShortcutChange(shortcut);
        if (result.ok) {
          setShortcutFeedback({
            kind: 'success',
            message: t('velo.preferences.shortcuts.savedSuccess'),
          });
        } else {
          setShortcutFeedback({
            kind: 'error',
            message: result.error || t('velo.preferences.shortcuts.recordFailed'),
          });
        }
      } catch (err) {
        const fallback = t('velo.preferences.shortcuts.recordFailed');
        setShortcutFeedback({
          kind: 'error',
          message: err instanceof Error && err.message ? err.message : fallback,
        });
      } finally {
        setIsSavingShortcut(false);
      }
    },
    [onQuickLaunchShortcutChange, t],
  );

  useEffect(() => {
    if (open) {
      onRefreshCacheInfoRef.current?.();
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      setIsRecordingShortcut(false);
      setShortcutFeedback(null);
      setPickerError(null);
      setConfirmingColdRebuild(false);
      setIsColdRebuilding(false);
      setColdRebuildError(null);
      setZoomedQr(null);
      return;
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (isRecordingShortcut) {
        event.preventDefault();
        event.stopPropagation();

        if (event.key === 'Escape') {
          setIsRecordingShortcut(false);
          return;
        }

        const parsed = eventToTauriShortcut(event);
        if (!parsed.ok) {
          if (parsed.reason === 'needModifier') {
            setShortcutFeedback({
              kind: 'error',
              message: t('velo.preferences.shortcuts.recordNeedModifier'),
            });
          }
          return;
        }

        setIsRecordingShortcut(false);
        void submitShortcut(parsed.shortcut);
        return;
      }

      if (event.key === 'Escape') {
        if (zoomedQr) {
          setZoomedQr(null);
          event.preventDefault();
          return;
        }
        onClose();
        event.preventDefault();
      }
    };

    window.addEventListener('keydown', handleKeyDown, isRecordingShortcut);
    return () => window.removeEventListener('keydown', handleKeyDown, isRecordingShortcut);
  }, [open, onClose, isRecordingShortcut, submitShortcut, t, zoomedQr]);

  useEffect(() => {
    const prev = prevLifecycleStateRef.current;
    prevLifecycleStateRef.current = lifecycleState;
    if (open && prev && prev !== 'Ready' && lifecycleState === 'Ready') {
      onRefreshCacheInfoRef.current?.();
      setColdRebuildFeedback(null);
    }
  }, [lifecycleState, open]);

  useEffect(() => {
    if (!open) {
      setColdRebuildFeedback(null);
      return;
    }
    setThresholdInput(sortThreshold.toString());
  }, [open, sortThreshold]);

  useEffect(() => {
    if (!open) {
      return;
    }
    setWatchRootInput(watchRoot);
    setIgnorePathsInput(ignorePaths.join('\n'));
    setIncludePathsInput(includePaths.join('\n'));
  }, [open, watchRoot, ignorePaths, includePaths]);

  useEffect(() => {
    return () => {
      if (manualScrollTimerRef.current !== null) {
        window.clearTimeout(manualScrollTimerRef.current);
      }
    };
  }, []);

  const handleContentScroll = useCallback(() => {
    const container = contentScrollRef.current;
    if (!container || isManualScrollRef.current) {
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const threshold = containerRect.top + 88;
    let current: SectionId = 'general';

    for (const id of SECTION_ORDER) {
      const node = sectionRefs.current[id];
      if (!node) continue;
      if (node.getBoundingClientRect().top <= threshold) {
        current = id;
      }
    }

    if (container.scrollHeight - container.scrollTop - container.clientHeight < 20) {
      current = 'about';
    }

    setActiveSection((prev) => (prev === current ? prev : current));
  }, []);

  const scrollToSection = useCallback((id: SectionId) => {
    setActiveSection(id);
    const node = sectionRefs.current[id];
    const container = contentScrollRef.current;
    if (!node || !container) {
      return;
    }

    isManualScrollRef.current = true;
    if (manualScrollTimerRef.current !== null) {
      window.clearTimeout(manualScrollTimerRef.current);
    }
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    manualScrollTimerRef.current = window.setTimeout(() => {
      isManualScrollRef.current = false;
      manualScrollTimerRef.current = null;
    }, 360);
  }, []);

  useEffect(() => {
    if (!open || !initialSection) {
      return;
    }
    const raf = requestAnimationFrame(() => {
      scrollToSection(initialSection);
    });
    return () => cancelAnimationFrame(raf);
  }, [initialSection, open, scrollToSection]);

  const commitThreshold = useCallback(() => {
    const numericText = thresholdInput.replace(/[^\d]/g, '');
    if (!numericText) {
      setThresholdInput(sortThreshold.toString());
      return;
    }
    const parsed = Number.parseInt(numericText, 10);
    if (Number.isNaN(parsed)) {
      setThresholdInput(sortThreshold.toString());
      return;
    }
    const normalized = Math.max(1, Math.round(parsed));
    onSortThresholdChange(normalized);
    setThresholdInput(normalized.toString());
  }, [onSortThresholdChange, sortThreshold, thresholdInput]);

  const handleThresholdChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const value = event.target.value;
    if (/^\d*$/.test(value)) {
      setThresholdInput(value);
    }
  };

  const { errorKey: watchRootErrorKey } = getWatchRootValidation(watchRootInput);
  const watchRootErrorMessage = watchRootErrorKey ? t(watchRootErrorKey) : null;

  const parsedIgnorePaths = useMemo(() => parseLines(ignorePathsInput), [ignorePathsInput]);
  const ignorePathsErrorMessage = useMemo(() => {
    const invalid = parsedIgnorePaths.find((line) => !isPathInputValid(line));
    return invalid ? t('ignorePaths.errors.absolute') : null;
  }, [parsedIgnorePaths, t]);

  const parsedIncludePaths = useMemo(() => parseLines(includePathsInput), [includePathsInput]);
  const includePathsErrorMessage = useMemo(() => {
    const invalid = parsedIncludePaths.find((line) => !isPathInputValid(line));
    return invalid ? t('includePaths.errors.absolute') : null;
  }, [parsedIncludePaths, t]);

  const hasValidationError = Boolean(
    watchRootErrorMessage || ignorePathsErrorMessage || includePathsErrorMessage,
  );

  const hasUnsavedIndexingChanges =
    watchRootInput.trim() !== watchRoot.trim() ||
    parsedIgnorePaths.join('\n') !== ignorePaths.join('\n') ||
    parsedIncludePaths.join('\n') !== includePaths.join('\n');

  const handlePickWatchRoot = useCallback(async () => {
    setPickerError(null);
    try {
      const selected = await invoke<string | null>('pick_folder', {
        initialPath: watchRootInput.trim() || undefined,
      });
      if (selected && selected.trim().length > 0) {
        setWatchRootInput(selected.trim());
      }
    } catch {
      setPickerError(t('velo.preferences.indexing.pickerFailed'));
    }
  }, [t, watchRootInput]);

  const handleAddIgnoreFolder = useCallback(async () => {
    setPickerError(null);
    try {
      const selected = await invoke<string | null>('pick_folder', {
        initialPath: watchRootInput.trim() || undefined,
      });
      const trimmed = selected?.trim();
      if (!trimmed) return;
      if (!parsedIgnorePaths.includes(trimmed)) {
        setIgnorePathsInput([...parsedIgnorePaths, trimmed].join('\n'));
      }
    } catch {
      setPickerError(t('velo.preferences.indexing.pickerFailed'));
    }
  }, [parsedIgnorePaths, t, watchRootInput]);

  const handleAddIncludeFolder = useCallback(async () => {
    setPickerError(null);
    try {
      const selected = await invoke<string | null>('pick_folder', {
        initialPath: watchRootInput.trim() || undefined,
      });
      const trimmed = selected?.trim();
      if (!trimmed) return;
      if (!parsedIncludePaths.includes(trimmed)) {
        setIncludePathsInput([...parsedIncludePaths, trimmed].join('\n'));
      }
    } catch {
      setPickerError(t('velo.preferences.indexing.pickerFailed'));
    }
  }, [parsedIncludePaths, t, watchRootInput]);

  const handleToggleIgnorePreset = useCallback(
    (presetPath: string) => {
      const exists = parsedIgnorePaths.includes(presetPath);
      const next = exists
        ? parsedIgnorePaths.filter((line) => line !== presetPath)
        : [...parsedIgnorePaths, presetPath];
      setIgnorePathsInput(next.join('\n'));
    },
    [parsedIgnorePaths],
  );

  const handleSave = (): void => {
    if (hasValidationError) {
      return;
    }
    commitThreshold();
    const trimmedWatchRoot = watchRootInput.trim();
    onWatchConfigChange({
      watchRoot: trimmedWatchRoot,
      ignorePaths: parsedIgnorePaths,
      includePaths: parsedIncludePaths,
    });
    setWatchRootInput(trimmedWatchRoot);
    setIgnorePathsInput(parsedIgnorePaths.join('\n'));
    setIncludePathsInput(parsedIncludePaths.join('\n'));
    onClose();
  };

  const handleReset = (): void => {
    setThresholdInput(defaultSortThreshold.toString());
    setWatchRootInput(defaultWatchRoot);
    setIgnorePathsInput(defaultIgnorePaths.join('\n'));
    setIncludePathsInput(defaultIncludePaths.join('\n'));
    setPickerError(null);
    onReset();
  };

  const handleOverlayClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (event.target === event.currentTarget) {
      onClose();
    }
  };

  const handleSyntaxClick = (query: string): void => {
    onTrySyntaxExample?.(query);
    onClose();
  };

  const handleConfirmColdRebuild = useCallback(async () => {
    if (!onColdRebuildCache || isColdRebuilding) {
      return;
    }
    setIsColdRebuilding(true);
    setColdRebuildError(null);
    setColdRebuildFeedback(null);
    try {
      await onColdRebuildCache();
      setConfirmingColdRebuild(false);
      setColdRebuildFeedback('旧缓存已清理，正在后台重新扫描磁盘并生成新缓存…');
      onRefreshCacheInfoRef.current?.();
    } catch (err) {
      const fallback = t('velo.preferences.cache.rebuildError');
      setColdRebuildError(err instanceof Error && err.message ? err.message : fallback);
    } finally {
      setIsColdRebuilding(false);
    }
  }, [isColdRebuilding, onColdRebuildCache, t]);

  if (!open) {
    return null;
  }

  const clampedUpdaterProgress = Math.max(
    0,
    Math.min(100, Number.isFinite(updaterProgress) ? Math.round(updaterProgress) : 0),
  );
  const hasUpdateAvailable = updaterStatus === 'available';
  const showUpdaterActionPanel =
    Boolean(updaterInfo) &&
    (updaterStatus === 'available' || updaterStatus === 'downloading' || updaterStatus === 'ready');
  const updaterStatusText = (() => {
    switch (updaterStatus) {
      case 'checking':
        return t('velo.preferences.updater.statusChecking');
      case 'up-to-date':
        return t('velo.preferences.updater.statusUpToDate');
      case 'available':
        return t('velo.preferences.updater.statusAvailable', {
          version: updaterInfo?.version ?? '',
        });
      case 'downloading':
        return t('velo.preferences.updater.statusDownloading', {
          version: updaterInfo?.version ?? '',
          percent: clampedUpdaterProgress,
        });
      case 'ready':
        return t('velo.preferences.updater.statusReady');
      case 'error':
        return updaterError || t('velo.preferences.updater.statusError');
      default:
        return t('velo.preferences.updater.statusIdle');
    }
  })();

  const shortcutKeycaps = formatShortcutKeycaps(quickLaunchShortcut);
  const canRestoreDefaultShortcut =
    Boolean(onQuickLaunchShortcutChange) && quickLaunchShortcut !== defaultQuickLaunchShortcut;
  const isRescanning = lifecycleState === 'Initializing' || lifecycleState === 'Updating';
  const lifecycleLabel = lifecycleState
    ? t(`statusBar.lifecycle.${lifecycleState}`, { defaultValue: lifecycleState })
    : null;
  const indexSummaryText =
    typeof scannedFiles === 'number' && Number.isFinite(scannedFiles) && scannedFiles >= 0
      ? t('velo.preferences.status.indexedCount', {
          formatted: scannedFiles.toLocaleString(),
          defaultValue: `${scannedFiles.toLocaleString()} indexed`,
        })
      : t('velo.preferences.status.indexedUnknown');

  const thresholdNumber = Number.parseInt(thresholdInput, 10);
  const cacheSizeText =
    cacheInfo && cacheInfo.dbExists
      ? formatBytes(cacheInfo.dbSizeBytes)
      : t('velo.preferences.cache.notPersisted');
  const cacheUpdatedText =
    cacheInfo && cacheInfo.lastModified ? formatCacheTimestamp(cacheInfo.lastModified) : '—';
  const cacheIndexedText =
    typeof scannedFiles === 'number' && Number.isFinite(scannedFiles) && scannedFiles >= 0
      ? scannedFiles.toLocaleString()
      : '—';

  return (
    <div
      className="preferences-overlay velo-prefs-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('preferences.title')}
      onClick={handleOverlayClick}
    >
      <div className="preferences-card velo-prefs-card">
        <aside className="velo-prefs-sidebar" aria-label={t('preferences.title')}>
          <div className="velo-prefs-sidebar__brand">
            <span className="velo-prefs-logo" aria-hidden="true">
              <VeloBrandMark size={30} />
            </span>
            <div className="velo-prefs-sidebar__meta">
              <h1 className="velo-prefs-sidebar__title">{t('preferences.title')}</h1>
              <span className="velo-prefs-sidebar__version">
                {t('velo.preferences.status.version')}
              </span>
            </div>
          </div>

          <nav className="velo-prefs-nav">
            {SECTION_ORDER.filter((id) => id !== 'ai' || Boolean(aiSectionProps)).map((id) => {
              const isActive = activeSection === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`velo-prefs-nav__item${isActive ? ' is-active' : ''}`}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => scrollToSection(id)}
                >
                  <span className="velo-prefs-nav__icon">
                    <SectionIcon id={id} />
                  </span>
                  <span className="velo-prefs-nav__label">
                    {id === 'ai'
                      ? t('velo.preferences.sections.ai', { defaultValue: 'AI 语义扩展' })
                      : t(`velo.preferences.sections.${id}`)}
                  </span>
                  {id === 'about' && hasUpdateAvailable ? (
                    <span
                      className="velo-prefs-nav__badge"
                      aria-label={t('velo.preferences.updater.availableBadge')}
                      title={t('velo.preferences.updater.availableBadge')}
                    />
                  ) : null}
                  {id === 'ai' && aiSectionProps?.config.enabled ? (
                    <span
                      className="velo-prefs-nav__badge velo-prefs-nav__badge--ai"
                      aria-label="AI 已启用"
                      title="AI 语义扩展已启用"
                    />
                  ) : null}
                </button>
              );
            })}
          </nav>
        </aside>

        <div className="velo-prefs-main">
          <div
            ref={contentScrollRef}
            className="velo-prefs-content"
            onScroll={handleContentScroll}
          >
            {/* 1. General & Appearance */}
            <section
              ref={(el) => {
                sectionRefs.current.general = el;
              }}
              id="velo-prefs-general"
              className="velo-prefs-section"
            >
              <header className="velo-prefs-section__header">
                <h2 className="velo-prefs-section__title">
                  {t('velo.preferences.sections.general')}
                </h2>
                <p className="velo-prefs-section__subtitle">{t('velo.preferences.subtitle')}</p>
              </header>

              <div className="velo-prefs-hero">
                <div className="velo-prefs-hero__info">
                  <span className="velo-prefs-hero__badge">
                    {t('velo.preferences.status.version')}
                  </span>
                  <span className="velo-prefs-hero__dot" aria-hidden="true" />
                  <span className="velo-prefs-hero__status velo-tabular">
                    <span
                      className={`velo-prefs-status-dot${isRescanning ? ' is-busy' : ''}`}
                      aria-hidden="true"
                    />
                    {indexSummaryText}
                    {lifecycleLabel ? ` · ${lifecycleLabel}` : ''}
                  </span>
                </div>
                {onRequestRescan ? (
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    onClick={onRequestRescan}
                    disabled={isRescanning}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M13 8a5 5 0 1 1-1.35-3.42" />
                      <path d="M13 2.5V5h-2.5" />
                    </svg>
                    {isRescanning
                      ? t('velo.preferences.status.rescanning')
                      : t('velo.preferences.status.rescan')}
                  </button>
                ) : null}
              </div>

              {fullDiskAccessStatus ? (
                <div
                  className={`velo-prefs-fda-card velo-prefs-fda-card--${
                    fullDiskAccessStatus === 'granted' ? 'granted' : 'personal'
                  }`}
                >
                  <div className="velo-prefs-fda-card__body">
                    <div className="velo-prefs-fda-card__header">
                      <span className="velo-prefs-row__title">完全磁盘访问权限</span>
                      <span
                        className={`velo-prefs-fda-badge velo-prefs-fda-badge--${
                          fullDiskAccessStatus === 'granted' ? 'granted' : 'personal'
                        }`}
                      >
                        {fullDiskAccessStatus === 'granted'
                          ? '已授权 · 全盘与聊天文件可用'
                          : '个人目录模式'}
                      </span>
                    </div>
                    <p className="velo-prefs-row__desc">
                      {fullDiskAccessStatus === 'granted'
                        ? '已解锁全盘文件及微信 / 企微 / 飞书文件极速检索。'
                        : '当前仅检索个人目录；AI 语义搜无需此权限。授权后可解锁全盘与微信 / 企微 / 飞书文件。'}
                    </p>
                  </div>
                  {fullDiskAccessStatus === 'denied' && onOpenFullDiskAccessGuide ? (
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs velo-prefs-fda-card__action"
                      onClick={onOpenFullDiskAccessGuide}
                    >
                      去开启全盘权限
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="velo-prefs-group">
                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">{t('preferences.appearance')}</p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.general.appearanceHint')}
                    </p>
                  </div>
                  <ThemeSwitcher className="velo-prefs-row__control" resetToken={themeResetToken} />
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">{t('preferences.language')}</p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.general.languageHint')}
                    </p>
                  </div>
                  <LanguageSwitcher className="velo-prefs-row__control" />
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.general.layoutModeTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.general.layoutModeHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <div className="velo-segmented velo-segmented--wide" role="group">
                      <button
                        type="button"
                        className={`velo-segmented__btn${layoutMode === 'workbench' ? ' is-active' : ''}`}
                        onClick={() => onLayoutModeChange?.('workbench')}
                        disabled={!onLayoutModeChange}
                      >
                        {t('velo.preferences.general.layoutWorkbench')}
                      </button>
                      <button
                        type="button"
                        className={`velo-segmented__btn${layoutMode === 'launcher' ? ' is-active' : ''}`}
                        onClick={() => onLayoutModeChange?.('launcher')}
                        disabled={!onLayoutModeChange}
                      >
                        {t('velo.preferences.general.layoutLauncher')}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.general.launchInLauncherModeTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.general.launchInLauncherModeHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={launchInLauncherMode}
                        onChange={(event) => onLaunchInLauncherModeChange?.(event.target.checked)}
                        disabled={!onLaunchInLauncherModeChange}
                        aria-label={t('velo.preferences.general.launchInLauncherModeTitle')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.general.viewModeTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.general.viewModeHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <div className="velo-segmented velo-segmented--wide" role="group">
                      <button
                        type="button"
                        className={`velo-segmented__btn${viewMode === 'list' ? ' is-active' : ''}`}
                        onClick={() => onViewModeChange?.('list')}
                        disabled={!onViewModeChange}
                      >
                        {t('velo.preferences.general.viewList')}
                      </button>
                      <button
                        type="button"
                        className={`velo-segmented__btn${viewMode === 'grid' ? ' is-active' : ''}`}
                        onClick={() => onViewModeChange?.('grid')}
                        disabled={!onViewModeChange}
                      >
                        {t('velo.preferences.general.viewGrid')}
                      </button>
                      <button
                        type="button"
                        className={`velo-segmented__btn${viewMode === 'projects' ? ' is-active' : ''}`}
                        aria-pressed={viewMode === 'projects'}
                        onClick={() => onViewModeChange?.('projects')}
                        disabled={!onViewModeChange}
                      >
                        {t('velo.projects.title', { defaultValue: '项目' })}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">{t('preferences.trayIcon.label')}</p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.general.trayIconHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={trayIconEnabled}
                        onChange={(event) => onTrayIconEnabledChange(event.target.checked)}
                        aria-label={t('preferences.trayIcon.label')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.general.preferredEditorTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.general.preferredEditorHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <select
                      className="velo-prefs-select"
                      value={preferredEditor}
                      onChange={(event) => onPreferredEditorChange?.(event.target.value)}
                      disabled={!onPreferredEditorChange}
                      aria-label={t('velo.preferences.general.preferredEditorTitle')}
                    >
                      <option value="">
                        {t('velo.preferences.general.editorSystemDefault')}
                      </option>
                      {editorOptions.map((editor) => (
                        <option key={editor.id} value={editor.id}>
                          {editor.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </section>

            {/* 2. Search & Interaction */}
            <section
              ref={(el) => {
                sectionRefs.current.search = el;
              }}
              id="velo-prefs-search"
              className="velo-prefs-section"
            >
              <header className="velo-prefs-section__header">
                <h2 className="velo-prefs-section__title">
                  {t('velo.preferences.sections.search')}
                </h2>
              </header>

              <div className="velo-prefs-group">
                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.search.cleanModeTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.search.cleanModeHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={cleanModeEnabled}
                        onChange={(event) => onCleanModeEnabledChange?.(event.target.checked)}
                        disabled={!onCleanModeEnabledChange}
                        aria-label={t('velo.preferences.search.cleanModeTitle')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.search.smartRankingTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.search.smartRankingHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={smartRankingEnabled}
                        onChange={(event) => onSmartRankingEnabledChange?.(event.target.checked)}
                        disabled={!onSmartRankingEnabledChange}
                        aria-label={t('velo.preferences.search.smartRankingTitle')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.search.quickHomeTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.search.quickHomeHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={quickHomeEnabled}
                        onChange={(event) => onQuickHomeEnabledChange?.(event.target.checked)}
                        disabled={!onQuickHomeEnabledChange}
                        aria-label={t('velo.preferences.search.quickHomeTitle')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.search.pinyinTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.search.pinyinHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={pinyinEnabled}
                        onChange={(event) => onPinyinEnabledChange?.(event.target.checked)}
                        disabled={!onPinyinEnabledChange}
                        aria-label={t('velo.preferences.search.pinyinTitle')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.search.hideOnOpenTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.search.hideOnOpenHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={hideOnOpen}
                        onChange={(event) => onHideOnOpenChange?.(event.target.checked)}
                        disabled={!onHideOnOpenChange}
                        aria-label={t('velo.preferences.search.hideOnOpenTitle')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row">
                  <div className="velo-prefs-row__copy">
                    <p className="velo-prefs-row__title">
                      {t('velo.preferences.search.clearOnQuickLaunchTitle')}
                    </p>
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.search.clearOnQuickLaunchHint')}
                    </p>
                  </div>
                  <div className="velo-prefs-row__control">
                    <label className="preferences-switch velo-prefs-switch">
                      <input
                        className="preferences-switch__input"
                        type="checkbox"
                        checked={clearOnQuickLaunch}
                        onChange={(event) => onClearOnQuickLaunchChange?.(event.target.checked)}
                        disabled={!onClearOnQuickLaunchChange}
                        aria-label={t('velo.preferences.search.clearOnQuickLaunchTitle')}
                      />
                      <span className="preferences-switch__track" aria-hidden="true" />
                    </label>
                  </div>
                </div>

                <div className="velo-prefs-row velo-prefs-row--stacked">
                  <div className="velo-prefs-row__top">
                    <div className="velo-prefs-row__copy">
                      <p className="velo-prefs-row__title">
                        {t('preferences.sortingLimit.label')}
                      </p>
                      <p className="velo-prefs-row__desc">
                        {t('velo.preferences.search.sortingLimitHint')}
                      </p>
                    </div>
                    <div className="velo-prefs-row__control">
                      <input
                        className="preferences-field preferences-number-input velo-prefs-number-input velo-tabular"
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={thresholdInput}
                        onChange={handleThresholdChange}
                        aria-label={t('preferences.sortingLimit.label')}
                      />
                    </div>
                  </div>
                  <div className="velo-prefs-chips" role="group">
                    {SORT_LIMIT_PRESETS.map((preset) => {
                      const isActive = thresholdNumber === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          className={`velo-prefs-chip velo-tabular${isActive ? ' is-active' : ''}`}
                          onClick={() => setThresholdInput(String(preset))}
                        >
                          {preset.toLocaleString()}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {/* 3. Indexing & Paths */}
            <section
              ref={(el) => {
                sectionRefs.current.indexing = el;
              }}
              id="velo-prefs-indexing"
              className="velo-prefs-section"
            >
              <header className="velo-prefs-section__header">
                <h2 className="velo-prefs-section__title">
                  {t('velo.preferences.sections.indexing')}
                </h2>
              </header>

              {pickerError ? (
                <p className="velo-inline-error velo-prefs-banner" role="status" aria-live="polite">
                  {pickerError}
                </p>
              ) : null}

              <div className="velo-prefs-group">
                <div className="velo-prefs-row velo-prefs-row--stacked">
                  <div className="velo-prefs-row__top">
                    <div className="velo-prefs-row__copy">
                      <p className="velo-prefs-row__title" title={t('watchRoot.help')}>
                        {t('watchRoot.label')}
                      </p>
                      <p className="velo-prefs-row__desc">{t('watchRoot.help')}</p>
                    </div>
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      onClick={() => void handlePickWatchRoot()}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.3 1.5h5.1A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
                      </svg>
                      {t('velo.preferences.indexing.chooseFolder')}
                    </button>
                  </div>

                  <input
                    className="preferences-field velo-prefs-input velo-prefs-mono"
                    type="text"
                    value={watchRootInput}
                    onChange={(event) => setWatchRootInput(event.target.value)}
                    aria-label={t('watchRoot.label')}
                    autoComplete="off"
                    spellCheck={false}
                  />

                  <div className="velo-prefs-chips-row">
                    <span className="velo-prefs-chips-label">
                      {t('velo.preferences.indexing.quickRootsLabel')}
                    </span>
                    <div className="velo-prefs-chips">
                      {QUICK_ROOT_PRESETS.map((preset) => {
                        const isActive = watchRootInput.trim() === preset.path;
                        return (
                          <button
                            key={preset.path}
                            type="button"
                            className={`velo-prefs-chip${isActive ? ' is-active' : ''}`}
                            onClick={() => setWatchRootInput(preset.path)}
                          >
                            {t(preset.labelKey)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {watchRootErrorMessage ? (
                    <p
                      className="permission-status permission-status--error preferences-field-error"
                      role="status"
                      aria-live="polite"
                    >
                      {watchRootErrorMessage}
                    </p>
                  ) : null}
                </div>

                <div className="velo-prefs-row velo-prefs-row--stacked">
                  <div className="velo-prefs-row__top">
                    <div className="velo-prefs-row__copy">
                      <p className="velo-prefs-row__title" title={t('ignorePaths.help')}>
                        {t('ignorePaths.label')}
                      </p>
                      <p className="velo-prefs-row__desc">{t('ignorePaths.help')}</p>
                    </div>
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      onClick={() => void handleAddIgnoreFolder()}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M8 3.5v9M3.5 8h9" />
                      </svg>
                      {t('velo.preferences.indexing.addFolder')}
                    </button>
                  </div>

                  <textarea
                    className="preferences-field preferences-textarea velo-prefs-textarea velo-prefs-mono"
                    value={ignorePathsInput}
                    onChange={(event) => setIgnorePathsInput(event.target.value)}
                    aria-label={t('ignorePaths.label')}
                    autoComplete="off"
                    spellCheck={false}
                    rows={4}
                  />

                  <div className="velo-prefs-chips-stack">
                    <span className="velo-prefs-chips-label">
                      {t('velo.preferences.indexing.ignorePresetsLabel')}
                    </span>
                    <div className="velo-prefs-chips">
                      {IGNORE_PATH_PRESETS.map((presetPath) => {
                        const isIncluded = parsedIgnorePaths.includes(presetPath);
                        return (
                          <button
                            key={presetPath}
                            type="button"
                            className={`velo-prefs-chip velo-prefs-mono${isIncluded ? ' is-active' : ''}`}
                            aria-pressed={isIncluded}
                            onClick={() => handleToggleIgnorePreset(presetPath)}
                          >
                            {isIncluded ? '− ' : '+ '}
                            {presetPath}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {ignorePathsErrorMessage ? (
                    <p
                      className="permission-status permission-status--error preferences-field-error"
                      role="status"
                      aria-live="polite"
                    >
                      {ignorePathsErrorMessage}
                    </p>
                  ) : null}
                </div>

                <div className="velo-prefs-row velo-prefs-row--stacked">
                  <div className="velo-prefs-row__top">
                    <div className="velo-prefs-row__copy">
                      <p className="velo-prefs-row__title" title={t('includePaths.help')}>
                        {t('includePaths.label')}
                      </p>
                      <p className="velo-prefs-row__desc">
                        {t('velo.preferences.indexing.includeHint')}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      onClick={() => void handleAddIncludeFolder()}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M8 3.5v9M3.5 8h9" />
                      </svg>
                      {t('velo.preferences.indexing.addFolder')}
                    </button>
                  </div>

                  <textarea
                    className="preferences-field preferences-textarea velo-prefs-textarea velo-prefs-mono"
                    value={includePathsInput}
                    onChange={(event) => setIncludePathsInput(event.target.value)}
                    aria-label={t('includePaths.label')}
                    autoComplete="off"
                    spellCheck={false}
                    rows={3}
                  />

                  {includePathsErrorMessage ? (
                    <p
                      className="permission-status permission-status--error preferences-field-error"
                      role="status"
                      aria-live="polite"
                    >
                      {includePathsErrorMessage}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="velo-prefs-cache-card">
                <div className="velo-prefs-cache-card__head">
                  <div className="velo-prefs-cache-card__title-wrap">
                    <span className="velo-prefs-cache-card__icon" aria-hidden="true">
                      <svg viewBox="0 0 16 16">
                        <ellipse cx="8" cy="3.8" rx="5.2" ry="2" />
                        <path d="M2.8 3.8v4.1c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V3.8" />
                        <path d="M2.8 7.9v4.1c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V7.9" />
                      </svg>
                    </span>
                    <div>
                      <h3 className="velo-prefs-cache-card__title">
                        {t('velo.preferences.cache.title')}
                        <code className="velo-prefs-cache-card__badge">
                          {t('velo.preferences.cache.dbBadge')}
                        </code>
                      </h3>
                      <p className="velo-prefs-row__desc">
                        {t('velo.preferences.cache.subtitle')}
                      </p>
                    </div>
                  </div>
                  {onRefreshCacheInfo ? (
                    <button
                      type="button"
                      className="velo-icon-btn"
                      onClick={onRefreshCacheInfo}
                      title={t('velo.preferences.cache.refresh')}
                      aria-label={t('velo.preferences.cache.refresh')}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M13 8a5 5 0 1 1-1.35-3.42" />
                        <path d="M13 2.5V5h-2.5" />
                      </svg>
                    </button>
                  ) : null}
                </div>

                <dl className="velo-prefs-cache-stats velo-tabular">
                  <div className="velo-prefs-cache-stat">
                    <dt>{t('velo.preferences.cache.sizeLabel')}</dt>
                    <dd>{cacheSizeText}</dd>
                  </div>
                  <div className="velo-prefs-cache-stat">
                    <dt>{t('velo.preferences.cache.lastUpdatedLabel')}</dt>
                    <dd>{cacheUpdatedText}</dd>
                  </div>
                  <div className="velo-prefs-cache-stat">
                    <dt>{t('velo.preferences.cache.indexedLabel')}</dt>
                    <dd>{cacheIndexedText}</dd>
                  </div>
                </dl>

                {cacheInfo?.dbPath ? (
                  <p className="velo-prefs-cache-path velo-prefs-mono" title={cacheInfo.dbPath}>
                    {cacheInfo.dbPath}
                  </p>
                ) : null}

                {coldRebuildError ? (
                  <p className="velo-inline-error" role="status" aria-live="polite">
                    {coldRebuildError}
                  </p>
                ) : null}

                {coldRebuildFeedback ? (
                  <p
                    className="velo-prefs-feedback velo-prefs-feedback--success"
                    role="status"
                    aria-live="polite"
                  >
                    {coldRebuildFeedback}
                  </p>
                ) : null}

                {confirmingColdRebuild ? (
                  <div className="velo-confirm-bar velo-prefs-cache-confirm" role="alertdialog">
                    <span className="velo-confirm-bar__text">
                      {t('velo.preferences.cache.confirmPrompt')}
                    </span>
                    <div className="velo-confirm-bar__actions">
                      <button
                        type="button"
                        className="velo-btn velo-btn--ghost velo-btn--xs"
                        onClick={() => setConfirmingColdRebuild(false)}
                        disabled={isColdRebuilding}
                      >
                        {t('velo.preferences.cache.cancelAction')}
                      </button>
                      <button
                        type="button"
                        className="velo-btn velo-btn--danger velo-btn--xs"
                        onClick={() => void handleConfirmColdRebuild()}
                        disabled={isColdRebuilding}
                      >
                        {isColdRebuilding
                          ? t('velo.preferences.cache.coldRebuilding')
                          : t('velo.preferences.cache.confirmAction')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="velo-prefs-cache-actions">
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      onClick={onRequestRescan}
                      disabled={!onRequestRescan || isRescanning || isColdRebuilding}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M13 8a5 5 0 1 1-1.35-3.42" />
                        <path d="M13 2.5V5h-2.5" />
                      </svg>
                      {isRescanning
                        ? t('velo.preferences.cache.warmRescanning')
                        : t('velo.preferences.cache.warmRescan')}
                    </button>
                    <button
                      type="button"
                      className="velo-btn velo-btn--danger-ghost velo-btn--xs"
                      onClick={() => {
                        setColdRebuildError(null);
                        setConfirmingColdRebuild(true);
                      }}
                      disabled={!onColdRebuildCache || isRescanning || isColdRebuilding}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M3 4.5h10M6 4.5V3.2h4v1.3M4.5 4.5l.6 8.3h5.8l.6-8.3" />
                      </svg>
                      {t('velo.preferences.cache.coldRebuild')}
                    </button>
                  </div>
                )}
              </div>
            </section>

            {/* 3.5. Optional AI Multimodal Add-on */}
            {aiSectionProps ? (
              <section
                ref={(el) => {
                  sectionRefs.current.ai = el;
                }}
                id="velo-prefs-ai"
                className="velo-prefs-section"
              >
                <header className="velo-prefs-section__header">
                  <h2 className="velo-prefs-section__title">
                    {t('ai.settings.tabTitle', { defaultValue: 'AI 语义扩展' })} (
                    {t('ai.toggle.optInBadge', { defaultValue: '可选' })})
                  </h2>
                </header>
                <AiSettingsSection {...aiSectionProps} />
              </section>
            ) : null}

            {/* 4. Shortcuts & Syntax */}
            <section
              ref={(el) => {
                sectionRefs.current.shortcuts = el;
              }}
              id="velo-prefs-shortcuts"
              className="velo-prefs-section"
            >
              <header className="velo-prefs-section__header">
                <h2 className="velo-prefs-section__title">
                  {t('velo.preferences.sections.shortcuts')}
                </h2>
              </header>

              <div className="velo-prefs-group">
                <div className="velo-prefs-row velo-prefs-row--stacked">
                  <div className="velo-prefs-row__top">
                    <div className="velo-prefs-row__copy">
                      <p className="velo-prefs-row__title">
                        {t('velo.preferences.shortcuts.quickLaunchTitle')}
                      </p>
                      <p className="velo-prefs-row__desc">
                        {t('velo.preferences.shortcuts.quickLaunchHint')}
                      </p>
                    </div>
                    <div className="velo-prefs-keycaps" aria-label={quickLaunchShortcut}>
                      {shortcutKeycaps.map((cap, idx) => (
                        <kbd key={`${cap}-${idx}`} className="velo-prefs-kbd">
                          {cap}
                        </kbd>
                      ))}
                    </div>
                  </div>

                  <div className="velo-prefs-recorder-actions">
                    <button
                      type="button"
                      className={`velo-btn velo-btn--xs${isRecordingShortcut ? ' velo-btn--primary velo-prefs-recording' : ' velo-btn--secondary'}`}
                      onClick={() => {
                        setShortcutFeedback(null);
                        setIsRecordingShortcut((prev) => !prev);
                      }}
                      disabled={!onQuickLaunchShortcutChange || isSavingShortcut}
                    >
                      {isRecordingShortcut
                        ? t('velo.preferences.shortcuts.recording')
                        : t('velo.preferences.shortcuts.record')}
                    </button>
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() => void submitShortcut(defaultQuickLaunchShortcut)}
                      disabled={!canRestoreDefaultShortcut || isSavingShortcut || isRecordingShortcut}
                    >
                      {t('velo.preferences.shortcuts.restoreDefault')}
                    </button>
                  </div>

                  {!onQuickLaunchShortcutChange ? (
                    <p className="velo-prefs-row__desc">
                      {t('velo.preferences.shortcuts.unavailable')}
                    </p>
                  ) : null}

                  {shortcutFeedback ? (
                    <p
                      className={`velo-prefs-feedback velo-prefs-feedback--${shortcutFeedback.kind}`}
                      role="status"
                      aria-live="polite"
                    >
                      {shortcutFeedback.message}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="velo-prefs-subcard">
                <h3 className="velo-prefs-subcard__title">
                  {t('velo.preferences.shortcuts.cheatSheetTitle')}
                </h3>
                <div className="velo-prefs-shortcut-grid">
                  {SHORTCUT_CHEAT_SHEET.map((item) => (
                    <div key={item.labelKey} className="velo-prefs-shortcut-item">
                      <span className="velo-prefs-shortcut-item__label">{t(item.labelKey)}</span>
                      <span className="velo-prefs-keycaps">
                        {item.keys.map((k) => (
                          <kbd key={k} className="velo-prefs-kbd velo-prefs-kbd--sm">
                            {k}
                          </kbd>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="velo-prefs-subcard">
                <div className="velo-prefs-subcard__head">
                  <h3 className="velo-prefs-subcard__title">
                    {t('velo.preferences.shortcuts.syntaxTitle')}
                  </h3>
                  <p className="velo-prefs-row__desc">
                    {t('velo.preferences.shortcuts.syntaxHint')}
                  </p>
                </div>
                <div className="velo-prefs-syntax-grid">
                  {SYNTAX_EXAMPLES.map((example) => (
                    <button
                      key={example.query}
                      type="button"
                      className="velo-prefs-syntax-chip"
                      onClick={() => handleSyntaxClick(example.query)}
                    >
                      <code className="velo-prefs-syntax-chip__code">{example.query}</code>
                      <span className="velo-prefs-syntax-chip__label">{t(example.labelKey)}</span>
                    </button>
                  ))}
                </div>
              </div>
            </section>

            {/* 5. About & Support */}
            <section
              ref={(el) => {
                sectionRefs.current.about = el;
              }}
              id="velo-prefs-about"
              className="velo-prefs-section"
            >
              <header className="velo-prefs-section__header">
                <h2 className="velo-prefs-section__title">
                  {t('velo.preferences.sections.about')}
                </h2>
              </header>

              <div className="velo-about-hero">
                <div className="velo-about-hero__main">
                  <VeloBrandMark size={52} />
                  <div className="velo-about-hero__copy">
                    <h3 className="velo-about-hero__title">
                      {t('velo.preferences.about.version')}
                    </h3>
                    <p className="velo-about-hero__tagline">
                      {t('velo.preferences.about.tagline')}
                    </p>
                    <div className="velo-about-pills">
                      <span className="velo-about-pill">
                        <span className="velo-about-pill__dot" aria-hidden="true" />
                        {t('velo.preferences.about.pills.localOnly')}
                      </span>
                      <span className="velo-about-pill">
                        <span className="velo-about-pill__dot" aria-hidden="true" />
                        {t('velo.preferences.about.pills.zeroTelemetry')}
                      </span>
                      <span className="velo-about-pill">
                        <span className="velo-about-pill__dot" aria-hidden="true" />
                        {t('velo.preferences.about.pills.mitOpenSource')}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="velo-updater-card">
                <div className="velo-updater-card__head">
                  <div className="velo-updater-card__info">
                    <div className="velo-updater-card__title-row">
                      <h3 className="velo-updater-card__title">
                        {t('velo.preferences.updater.title')}
                      </h3>
                      <span className="velo-updater-card__version velo-tabular">
                        {t('velo.preferences.updater.currentVersion', {
                          version: CURRENT_APP_VERSION,
                        })}
                      </span>
                      {hasUpdateAvailable ? (
                        <span className="velo-updater-card__badge">
                          {t('velo.preferences.updater.availableBadge')}
                        </span>
                      ) : null}
                    </div>
                    <p
                      className={`velo-updater-card__status${
                        updaterStatus === 'error' ? ' is-error' : ''
                      }${updaterStatus === 'up-to-date' ? ' is-ok' : ''}`}
                      role="status"
                      aria-live="polite"
                    >
                      {updaterStatusText}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    onClick={() => void onCheckForUpdates?.()}
                    disabled={
                      !onCheckForUpdates ||
                      updaterStatus === 'checking' ||
                      updaterStatus === 'downloading' ||
                      updaterStatus === 'ready'
                    }
                  >
                    {updaterStatus === 'checking'
                      ? t('velo.preferences.updater.checking')
                      : t('velo.preferences.updater.check')}
                  </button>
                </div>

                {showUpdaterActionPanel && updaterInfo ? (
                  <div className="velo-updater-card__update">
                    <div className="velo-updater-card__release-head">
                      <span className="velo-updater-card__release-ver velo-tabular">
                        v{updaterInfo.version}
                      </span>
                      {updaterInfo.date ? (
                        <span className="velo-updater-card__release-date velo-tabular">
                          {updaterInfo.date.slice(0, 10)}
                        </span>
                      ) : null}
                    </div>
                    {updaterInfo.notes ? (
                      <div className="velo-updater-card__notes">
                        <span className="velo-updater-card__notes-label">
                          {t('velo.preferences.updater.notesLabel')}
                        </span>
                        <p>{updaterInfo.notes}</p>
                      </div>
                    ) : null}

                    {updaterStatus === 'downloading' || updaterStatus === 'ready' ? (
                      <div className="velo-updater-progress" aria-live="polite">
                        <div className="velo-updater-progress__track">
                          <div
                            className="velo-updater-progress__fill"
                            style={{ width: `${clampedUpdaterProgress}%` }}
                          />
                        </div>
                        <span className="velo-updater-progress__label velo-tabular">
                          {updaterStatus === 'ready'
                            ? t('velo.preferences.updater.ready')
                            : t('velo.preferences.updater.downloading', {
                                percent: clampedUpdaterProgress,
                              })}
                        </span>
                      </div>
                    ) : null}

                    <div className="velo-updater-card__actions">
                      <button
                        type="button"
                        className="velo-btn velo-btn--primary velo-btn--xs"
                        onClick={() => void onInstallUpdate?.()}
                        disabled={
                          !onInstallUpdate ||
                          updaterStatus === 'downloading' ||
                          updaterStatus === 'ready'
                        }
                      >
                        {updaterStatus === 'downloading'
                          ? t('velo.preferences.updater.downloading', {
                              percent: clampedUpdaterProgress,
                            })
                          : updaterStatus === 'ready'
                            ? t('velo.preferences.updater.ready')
                            : t('velo.preferences.updater.install')}
                      </button>
                    </div>
                  </div>
                ) : null}

                {updaterStatus === 'error' && updaterError ? (
                  <p className="velo-inline-error" role="status" aria-live="polite">
                    {updaterError}
                  </p>
                ) : null}
              </div>

              <div className="velo-about-author">
                <div className="velo-about-author__header">
                  <img
                    src={authorAvatarImg}
                    alt="Jason"
                    className="velo-about-author__avatar-img"
                  />
                  <div className="velo-about-author__identity">
                    <span className="velo-about-author__name">
                      {t('velo.preferences.about.author.name')}
                    </span>
                    <span className="velo-about-author__role">
                      {t('velo.preferences.about.author.role')}
                    </span>
                  </div>
                </div>
                <p className="velo-about-author__note">
                  {t('velo.preferences.about.author.note')}
                </p>
                <div className="velo-about-author__links">
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    onClick={() => void openExternalUrl(AUTHOR_X_URL)}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M2.5 2.5h2.6l3.1 4.2 3.6-4.2h1.6L8.9 7.7l4.6 5.8h-2.6L7.6 9.1l-3.9 4.4H2.1l4.8-5.4-4.4-5.6Z" />
                    </svg>
                    {t('velo.preferences.about.author.x')}
                  </button>
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    onClick={() => void openExternalUrl(AUTHOR_GITHUB_URL)}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M6.2 12.6c-2.6.8-2.6-1.3-3.6-1.6m7.2 3.2v-2.1c0-.6.1-1-.3-1.4 1.6-.2 3.2-.8 3.2-3.5 0-.8-.3-1.4-.7-1.9.1-.2.3-1-.1-2 0 0-.6-.2-2 .7a6.9 6.9 0 0 0-3.6 0c-1.4-.9-2-.7-2-.7-.4 1-.2 1.8-.1 2-.5.5-.7 1.1-.7 1.9 0 2.7 1.6 3.3 3.2 3.5-.3.3-.4.7-.4 1.4v2.1" />
                    </svg>
                    {t('velo.preferences.about.author.github')}
                  </button>
                  <button
                    type="button"
                    className="velo-btn velo-btn--ghost velo-btn--xs velo-about-author__upstream"
                    onClick={() => void openExternalUrl(UPSTREAM_CARDINAL_URL)}
                  >
                    {t('velo.preferences.about.author.upstream')}
                  </button>
                </div>
              </div>

              <div className="velo-donate-card">
                <div className="velo-donate-card__head">
                  <h3 className="velo-donate-card__title">
                    {t('velo.preferences.about.donate.title')}
                  </h3>
                  <p className="velo-donate-card__caption">
                    {t('velo.preferences.about.donate.caption')}
                  </p>
                </div>

                <div className="velo-donate-grid">
                  <div className="velo-donate-item velo-donate-item--alipay">
                    <div className="velo-donate-item__header">
                      <span className="velo-donate-item__dot" aria-hidden="true" />
                      <span className="velo-donate-item__name">
                        {t('velo.preferences.about.donate.alipayTitle')}
                      </span>
                    </div>
                    <DonateQrFrame
                      src={donateAlipayImg}
                      alt={t('velo.preferences.about.donate.alipayTitle')}
                      pendingLabel={t('velo.preferences.about.donate.qrPending')}
                      variant="white"
                      zoomLabel={t('velo.preferences.about.donate.zoomHint')}
                      onZoom={() =>
                        setZoomedQr({
                          src: donateAlipayImg,
                          title: t('velo.preferences.about.donate.alipayTitle'),
                          hint: t('velo.preferences.about.donate.alipayHint'),
                        })
                      }
                    />
                    <span className="velo-donate-item__hint">
                      {t('velo.preferences.about.donate.alipayHint')}
                    </span>
                  </div>

                  <div className="velo-donate-item velo-donate-item--whatsapp">
                    <div className="velo-donate-item__header">
                      <span className="velo-donate-item__dot" aria-hidden="true" />
                      <span className="velo-donate-item__name">
                        {t('velo.preferences.about.donate.whatsappTitle')}
                      </span>
                    </div>
                    <DonateQrFrame
                      src={contactWhatsappImg}
                      alt={t('velo.preferences.about.donate.whatsappTitle')}
                      pendingLabel={t('velo.preferences.about.donate.qrPending')}
                      variant="white"
                      zoomLabel={t('velo.preferences.about.donate.zoomHint')}
                      onZoom={() =>
                        setZoomedQr({
                          src: contactWhatsappImg,
                          title: t('velo.preferences.about.donate.whatsappTitle'),
                          hint: t('velo.preferences.about.donate.whatsappHint'),
                        })
                      }
                    />
                    <span className="velo-donate-item__hint">
                      {t('velo.preferences.about.donate.whatsappHint')}
                    </span>
                  </div>
                </div>

                <p className="velo-donate-card__disclaimer">
                  {t('velo.preferences.about.donate.disclaimer')}
                </p>
              </div>
            </section>
          </div>

          <footer className="preferences-card__footer velo-prefs-footer">
            <div className="velo-prefs-footer__status">
              {hasUnsavedIndexingChanges ? (
                <span className="velo-prefs-unsaved-cue">
                  <span className="velo-prefs-unsaved-dot" aria-hidden="true" />
                  {t('velo.preferences.status.unsaved')}
                </span>
              ) : null}
            </div>
            <div className="velo-prefs-footer__actions">
              <button className="preferences-reset velo-prefs-btn-secondary" type="button" onClick={handleReset}>
                {t('preferences.reset')}
              </button>
              <button
                className="preferences-reset velo-prefs-btn-ghost"
                type="button"
                onClick={onClose}
              >
                {t('preferences.close')}
              </button>
              <button
                className="preferences-save velo-prefs-btn-primary"
                type="button"
                onClick={handleSave}
                disabled={hasValidationError}
              >
                {t('preferences.save')}
              </button>
            </div>
          </footer>
        </div>
      </div>

      {zoomedQr ? (
        <div
          className="velo-qr-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={zoomedQr.title}
          onClick={(event) => {
            event.stopPropagation();
            setZoomedQr(null);
          }}
        >
          <div
            className="velo-qr-lightbox__card"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="velo-qr-lightbox__head">
              <span className="velo-qr-lightbox__title">{zoomedQr.title}</span>
              <button
                type="button"
                className="velo-icon-btn"
                onClick={() => setZoomedQr(null)}
                aria-label={t('velo.preferences.about.donate.closeZoom')}
                title={t('velo.preferences.about.donate.closeZoom')}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            </div>
            <div className="velo-qr-lightbox__frame">
              <img src={zoomedQr.src} alt={zoomedQr.title} />
            </div>
            <p className="velo-qr-lightbox__hint">{zoomedQr.hint}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default PreferencesOverlay;
