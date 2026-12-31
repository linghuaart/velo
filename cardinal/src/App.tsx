import { lazy, Suspense, useRef, useCallback, useEffect, useMemo, useState } from 'react';
import type { ChangeEvent, CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import './App.css';
import './styles/velo.css';
import { FileRow } from './components/FileRow';
import { SearchBar } from './components/SearchBar';
import { FilesTabContent } from './components/FilesTabContent';
import type { PreferencesSectionId } from './components/PreferencesOverlay';
import type { AiSettingsSectionProps } from './components/AiSettingsSection';
import type { AiSearchHit, AiSearchRequest, FileModality } from './types/ai';
import type {
  AiBrowseRequest,
  AiClusterRequest,
  AiVisualMapRequest,
} from './types/aiVisual';
import StatusBar from './components/StatusBar';
import { VeloFilterBar } from './components/VeloFilterBar';
import { PreviewInspector } from './components/PreviewInspector';
import { QuickHomePanel } from './components/QuickHomePanel';

const LazyPermissionOverlay = lazy(() =>
  import('./components/PermissionOverlay').then((m) => ({ default: m.PermissionOverlay })),
);
const LazyPreferencesOverlay = lazy(() => import('./components/PreferencesOverlay'));
const LazyAiWorkbenchShell = lazy(() =>
  import('./components/AiWorkbenchShell').then((m) => ({ default: m.AiWorkbenchShell })),
);
const LazyCommandPalette = lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
import type { NodeInfoResponse, SearchResultItem } from './types/search';
import type { ResultsSummaryPayload } from './types/ipc';
import type { SlabIndex } from './types/slab';
import type {
  CacheInfoPayload,
  EditorInfo,
  LayoutMode,
  QuickScopeInfo,
  SavedSearch,
  TrashResult,
  ViewMode,
} from './types/velo';
import { useColumnResize } from './hooks/useColumnResize';
import { useContextMenu } from './hooks/useContextMenu';
import { useFileSearch } from './hooks/useFileSearch';
import { useEventColumnWidths } from './hooks/useEventColumnWidths';
import { useRecentFSEvents } from './hooks/useRecentFSEvents';
import { DEFAULT_SORTABLE_RESULT_THRESHOLD, useRemoteSort } from './hooks/useRemoteSort';
import { useSelection } from './hooks/useSelection';
import { useQuickLook } from './hooks/useQuickLook';
import { ROW_HEIGHT, OVERSCAN_ROW_COUNT } from './constants';
import type { VirtualListHandle } from './components/VirtualList';
import FSEventsPanel from './components/FSEventsPanel';
import type { FSEventsPanelHandle } from './components/FSEventsPanel';
import { useTranslation } from 'react-i18next';
import { useFullDiskAccessPermission } from './hooks/useFullDiskAccessPermission';
import type { DisplayState } from './components/StateDisplay';
import { openResultPath } from './utils/openResultPath';
import { openPreferences } from './utils/openPreferences';
import { useStableEvent } from './hooks/useStableEvent';
import { useAppHotkeys } from './hooks/useAppHotkeys';
import { useAppPreferences } from './hooks/useAppPreferences';
import { useAppWindowListeners } from './hooks/useAppWindowListeners';
import { useFilesTabEffects } from './hooks/useFilesTabEffects';
import { useFilesTabState } from './hooks/useFilesTabState';
import { useVeloSearchPrefs } from './hooks/useVeloSearchPrefs';
import { useUpdater } from './hooks/useUpdater';
import { useAiModule } from './hooks/useAiModule';
import {
  formatDirectoryScopeQuery,
  loadSavedSearches,
  saveSavedSearches,
} from './utils/veloQueryFilters';
import {
  isPathPinned,
  loadPinnedItems,
  removePinnedPaths,
  togglePinnedItem,
  type PinnedItem,
} from './utils/pinnedItems';
import {
  computeFrecencyScoreMap,
  loadFrecencyRecords,
  recordFileOpen,
  removeFrecencyPaths,
  type FrecencyRecord,
} from './utils/frecency';
import { updateQuickLaunchShortcut } from './utils/globalShortcuts';
import {
  applyThemePreference,
  getStoredThemePreference,
  persistThemePreference,
  type ThemePreference,
} from './theme';

const LAYOUT_MODE_KEY = 'velo.layoutMode';
const VIEW_MODE_KEY = 'velo.viewMode';
const INSPECTOR_OPEN_KEY = 'velo.inspectorOpen';

const CODE_TEXT_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'rs',
  'py',
  'go',
  'java',
  'kt',
  'swift',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'xml',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'env',
  'md',
  'markdown',
  'txt',
  'log',
  'sh',
  'zsh',
  'bash',
  'sql',
  'graphql',
  'vue',
  'svelte',
  'rb',
  'php',
  'lua',
  'dockerfile',
  'makefile',
]);

function isCodeOrTextFilePath(filePath: string): boolean {
  const slashIdx = filePath.lastIndexOf('/');
  const name = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === name.length - 1) {
    return CODE_TEXT_EXTENSIONS.has(name.toLowerCase());
  }
  return CODE_TEXT_EXTENSIONS.has(name.slice(dotIdx + 1).toLowerCase());
}

function readStoredLayoutMode(): LayoutMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'workbench';
    const raw = window.localStorage.getItem(LAYOUT_MODE_KEY);
    if (raw === 'launcher' || raw === 'compact') return 'launcher';
    return 'workbench';
  } catch {
    return 'workbench';
  }
}

function readStoredString<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    return raw && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function writeStoredValue(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage write failures in restricted environments.
  }
}

const isEditableElement = (target: EventTarget | null): boolean => {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
};

const isInteractiveButton = (target: EventTarget | null): boolean => {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return Boolean(el.closest('button, a, [role="menuitem"], [role="tab"]'));
};

function computeGridColumns(): number {
  const gridEl = document.querySelector<HTMLElement>('.velo-grid');
  if (!gridEl) return 1;
  const cards = gridEl.querySelectorAll<HTMLElement>('.velo-card');
  if (cards.length >= 2) {
    const firstTop = cards[0].offsetTop;
    let count = 0;
    for (let i = 0; i < cards.length; i += 1) {
      if (Math.abs(cards[i].offsetTop - firstTop) <= 4) {
        count += 1;
      } else {
        break;
      }
    }
    if (count > 0) return count;
  }
  const style = window.getComputedStyle(gridEl);
  const gap = parseFloat(style.columnGap || style.gap || '12') || 12;
  const width = gridEl.clientWidth;
  if (width <= 0) return 1;
  return Math.max(1, Math.floor((width + gap) / (152 + gap)));
}

function App() {
  const {
    prefs: searchPrefs,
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
    defaults: defaultSearchPrefs,
  } = useVeloSearchPrefs();

  const [browseAllInEmptyQuery, setBrowseAllInEmptyQuery] = useState(false);

  const {
    state,
    searchParams,
    updateSearchParams,
    queueSearch,
    queueDirectorySearch,
    queueDirectoryScopeOpen,
    applyDirectoryScope,
    applyQueryAndDirectory,
    handleStatusUpdate,
    setLifecycleState,
    requestRescan,
  } = useFileSearch({
    suppressEmptySearch: searchPrefs.quickHomeEnabled && !browseAllInEmptyQuery,
  });
  const {
    results,
    resultsVersion,
    scannedFiles,
    processedEvents,
    rescanErrors,
    currentQuery,
    currentDirectoryQuery,
    highlightTerms,
    showLoadingUI,
    initialFetchCompleted,
    durationMs,
    resultCount,
    noiseHiddenCount,
    searchError,
    lifecycleState,
  } = state;

  const eventsPanelRef = useRef<FSEventsPanelHandle | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const virtualListRef = useRef<VirtualListHandle | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Keep backend pinyin matching & clean mode synced with user preferences.
  useEffect(() => {
    const currentEffectivePinyin = searchParams.pinyinEnabled !== false;
    const currentEffectiveClean = searchParams.cleanMode !== false;
    const patch: Partial<typeof searchParams> = {};
    if (currentEffectivePinyin !== searchPrefs.pinyinEnabled) {
      patch.pinyinEnabled = searchPrefs.pinyinEnabled;
    }
    if (currentEffectiveClean !== searchPrefs.cleanModeEnabled) {
      patch.cleanMode = searchPrefs.cleanModeEnabled;
    }
    if (Object.keys(patch).length > 0) {
      updateSearchParams(patch);
    }
  }, [
    searchParams.cleanMode,
    searchParams.pinyinEnabled,
    searchPrefs.cleanModeEnabled,
    searchPrefs.pinyinEnabled,
    updateSearchParams,
  ]);

  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() => readStoredLayoutMode());
  const prevLayoutModeRef = useRef<LayoutMode>(layoutMode);
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    readStoredString<ViewMode>(VIEW_MODE_KEY, ['list', 'grid', 'projects'], 'list'),
  );
  const effectiveViewMode: ViewMode = layoutMode === 'launcher' ? 'list' : viewMode;
  const projectQuickOpenPathsRef = useRef<readonly string[]>([]);
  const handleProjectQuickOpenPathsChange = useCallback((paths: readonly string[]) => {
    projectQuickOpenPathsRef.current = paths;
  }, []);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() =>
    readStoredBool(INSPECTOR_OPEN_KEY, true),
  );
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>(() => loadSavedSearches());
  const [pinnedItems, setPinnedItems] = useState<PinnedItem[]>(() => loadPinnedItems());
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [paletteTrashPaths, setPaletteTrashPaths] = useState<string[] | null>(null);
  const [availableEditors, setAvailableEditors] = useState<EditorInfo[]>([]);
  const [quickScopes, setQuickScopes] = useState<QuickScopeInfo[]>([]);
  const [appBundlePath, setAppBundlePath] = useState<string | null>(null);
  const [cacheInfo, setCacheInfo] = useState<CacheInfoPayload | null>(null);
  const [resultsSummary, setResultsSummary] = useState<ResultsSummaryPayload | null>(null);
  const resultsSummarySeqRef = useRef(0);
  const [frecencyRecords, setFrecencyRecords] = useState<FrecencyRecord[]>(() =>
    loadFrecencyRecords(),
  );
  const [gridResolvedItems, setGridResolvedItems] = useState<readonly SearchResultItem[]>([]);
  const gridResolvedItemsRef = useRef<readonly SearchResultItem[]>([]);
  gridResolvedItemsRef.current = gridResolvedItems;
  const [themePreference, setThemePreference] = useState<ThemePreference>(() =>
    getStoredThemePreference(),
  );
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const updater = useUpdater({ autoCheckOnMount: true, delayMs: 6000 });
  const ai = useAiModule();
  const [searchMode, setSearchMode] = useState<'fast' | 'ai'>('fast');
  const [aiInitialSimilarPath, setAiInitialSimilarPath] = useState<string | null>(null);
  const [preferencesInitialSection, setPreferencesInitialSection] = useState<
    PreferencesSectionId | undefined
  >(undefined);

  // Immediately exit AI workbench mode if user disables AI add-on.
  useEffect(() => {
    if (!ai.config.enabled && searchMode === 'ai') {
      setSearchMode('fast');
      setAiInitialSimilarPath(null);
    }
  }, [ai.config.enabled, searchMode]);

  const recentFiles = useMemo(
    () => [...frecencyRecords].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, 9),
    [frecencyRecords],
  );
  const quickHomeLaunchPaths = useMemo(() => {
    const pinnedSet = new Set(pinnedItems.map((item) => item.path));
    return [
      ...pinnedItems.map((item) => item.path),
      ...recentFiles.filter((record) => !pinnedSet.has(record.path)).map((record) => record.path),
    ].slice(0, 9);
  }, [pinnedItems, recentFiles]);
  const frecencyScoresRef = useRef<Record<string, number>>({});
  frecencyScoresRef.current = useMemo(
    () => computeFrecencyScoreMap(frecencyRecords),
    [frecencyRecords],
  );

  useEffect(() => {
    writeStoredValue(LAYOUT_MODE_KEY, layoutMode);
    if (prevLayoutModeRef.current !== layoutMode || layoutMode === 'launcher') {
      prevLayoutModeRef.current = layoutMode;
      if (typeof invoke === 'function') {
        void Promise.resolve(invoke('set_layout_window_mode', { mode: layoutMode })).catch(
          () => {},
        );
      }
    }
  }, [layoutMode]);

  useEffect(() => {
    writeStoredValue(VIEW_MODE_KEY, viewMode);
  }, [viewMode]);

  useEffect(() => {
    writeStoredValue(INSPECTOR_OPEN_KEY, String(inspectorOpen));
  }, [inspectorOpen]);

  useEffect(() => {
    if (typeof invoke !== 'function') return;
    let cancelled = false;
    void Promise.resolve(invoke<EditorInfo[]>('get_available_editors'))
      .then((editors) => {
        if (!cancelled && Array.isArray(editors)) {
          setAvailableEditors(editors);
        }
      })
      .catch(() => {
        // Non-Tauri or test environments simply omit detected editors.
      });
    void Promise.resolve(invoke<QuickScopeInfo[]>('get_quick_scopes'))
      .then((scopes) => {
        if (!cancelled && Array.isArray(scopes)) {
          setQuickScopes(scopes);
        }
      })
      .catch(() => {});
    void Promise.resolve(invoke<string | null>('get_app_bundle_path'))
      .then((bundlePath) => {
        if (!cancelled && typeof bundlePath === 'string' && bundlePath.trim()) {
          setAppBundlePath(bundlePath);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshCacheInfo = useCallback(() => {
    if (typeof invoke !== 'function') return;
    void Promise.resolve(invoke<CacheInfoPayload>('get_cache_info'))
      .then((info) => {
        if (info && typeof info.dbPath === 'string') {
          setCacheInfo(info);
        }
      })
      .catch(() => {});
  }, []);

  const { colWidths, onResizeStart, autoFitColumns } = useColumnResize();
  const { caseSensitive, directoryQuery, directoryScopeOpen } = searchParams;
  const { eventColWidths, onEventResizeStart, autoFitEventColumns } = useEventColumnWidths();
  const { t, i18n } = useTranslation();

  const {
    sortState,
    displayedResults,
    displayedResultsVersion,
    sortThreshold,
    setSortThreshold,
    sortDisabledTooltip,
    sortButtonsDisabled,
    handleSortToggle,
  } = useRemoteSort(results, resultsVersion, i18n.language, (limit) =>
    t('sorting.disabled', { limit }),
  );

  const [smartRankedView, setSmartRankedView] = useState<{
    version: number;
    results: SlabIndex[];
  } | null>(null);
  const [smartRankSettledVersion, setSmartRankSettledVersion] = useState<number>(-1);
  const smartRankSeqRef = useRef(0);

  const smartRankEligible =
    sortState === null &&
    searchPrefs.smartRankingEnabled &&
    currentQuery.trim().length > 0 &&
    displayedResults.length > 1 &&
    displayedResults.length <= 5000;

  useEffect(() => {
    if (!smartRankEligible || typeof invoke !== 'function') {
      smartRankSeqRef.current += 1;
      setSmartRankedView((prev) => (prev === null ? prev : null));
      return;
    }

    const seq = smartRankSeqRef.current + 1;
    smartRankSeqRef.current = seq;
    const versionSnapshot = displayedResultsVersion;

    void Promise.resolve(
      invoke<SlabIndex[]>('get_smart_ranked_view', {
        results: displayedResults,
        query: currentQuery,
        frecencyScores: frecencyScoresRef.current,
        limit: 5000,
      }),
    )
      .then((ranked) => {
        if (smartRankSeqRef.current !== seq) return;
        if (Array.isArray(ranked) && ranked.length === displayedResults.length) {
          setSmartRankedView({ version: versionSnapshot, results: ranked });
        }
        if (effectiveViewMode === 'grid' || effectiveViewMode === 'projects') {
          setSmartRankSettledVersion(versionSnapshot);
        }
      })
      .catch(() => {
        if (smartRankSeqRef.current !== seq) return;
        // Fallback silently to displayedResults if IPC unavailable (e.g. unit tests).
        if (effectiveViewMode === 'grid' || effectiveViewMode === 'projects') {
          setSmartRankSettledVersion(versionSnapshot);
        }
      });

    return () => {
      smartRankSeqRef.current += 1;
    };
  }, [
    currentQuery,
    displayedResults,
    displayedResultsVersion,
    effectiveViewMode,
    smartRankEligible,
  ]);

  const hasFreshSmartRanking =
    smartRankEligible && smartRankedView?.version === displayedResultsVersion;
  const isSmartRankingPending =
    (effectiveViewMode === 'grid' || effectiveViewMode === 'projects') &&
    smartRankEligible &&
    !hasFreshSmartRanking &&
    smartRankSettledVersion !== displayedResultsVersion;
  const effectiveResults = hasFreshSmartRanking ? smartRankedView.results : displayedResults;
  const effectiveResultsVersion = displayedResultsVersion * 2 + (hasFreshSmartRanking ? 1 : 0);

  const {
    selectedIndices,
    selectedIndicesRef,
    activeRowIndex,
    selectedPaths: listSelectedPaths,
    handleRowSelect,
    selectSingleRow,
    clearSelection,
    moveSelection,
  } = useSelection(effectiveResults, effectiveResultsVersion, virtualListRef, {
    getItemFallback: (index) => gridResolvedItemsRef.current[index],
  });

  // In grid/projects mode VirtualList isn't mounted, so resolve selected paths from gridResolvedItems.
  const selectedPaths = useMemo(() => {
    if (effectiveViewMode !== 'grid' && effectiveViewMode !== 'projects') {
      return listSelectedPaths;
    }
    if (listSelectedPaths.length > 0) {
      return listSelectedPaths;
    }
    return selectedIndices
      .map((index) => gridResolvedItems[index]?.path)
      .filter((p): p is string => Boolean(p));
  }, [effectiveViewMode, gridResolvedItems, listSelectedPaths, selectedIndices]);

  const showQuickHomeRef = useRef(false);

  const handleOpenPath = useCallback(
    (path: string) => {
      if (!path) return;
      setFrecencyRecords(recordFileOpen(path));
      if (searchPrefs.preferredEditor && isCodeOrTextFilePath(path)) {
        void invoke('open_in_editor', { path, editor: searchPrefs.preferredEditor }).catch(() => {
          openResultPath(path);
        });
      } else {
        openResultPath(path);
      }
      if (searchPrefs.hideOnOpen) {
        void invoke('hide_main_window').catch(() => {});
      }
    },
    [searchPrefs.hideOnOpen, searchPrefs.preferredEditor],
  );

  const navigateFromSearchToResults = useCallback(() => {
    if (showQuickHomeRef.current) {
      const firstRecentBtn = document.querySelector<HTMLButtonElement>('.velo-home-recent-row');
      if (firstRecentBtn) {
        firstRecentBtn.focus();
      }
      return;
    }
    if (effectiveResults.length === 0) {
      return;
    }

    selectSingleRow(0);
    searchInputRef.current?.blur();
  }, [effectiveResults.length, selectSingleRow]);

  const {
    activeTab,
    onTabChange,
    isSearchFocused,
    handleSearchFocus,
    handleSearchBlur,
    eventFilterQuery,
    setEventFilterQuery,
    searchInputValue,
    directoryInputValue,
    onQueryChange,
    onDirectoryQueryChange,
    onDirectoryInputKeyDown,
    onSearchInputKeyDown,
    submitFilesQuery,
  } = useFilesTabState({
    searchQuery: searchParams.query,
    directoryQuery,
    queueSearch,
    queueDirectorySearch,
    onNavigateFromSearchToResults: navigateFromSearchToResults,
  });

  const { filteredEvents } = useRecentFSEvents({
    caseSensitive,
    isActive: activeTab === 'events',
    eventFilterQuery,
  });

  const activeSelectedPaths = useMemo(
    () => (activeTab === 'files' ? selectedPaths : []),
    [activeTab, selectedPaths],
  );

  const getQuickLookPaths = useCallback(() => activeSelectedPaths, [activeSelectedPaths]);

  const { toggleQuickLook, updateQuickLook, closeQuickLook } = useQuickLook({
    getPaths: getQuickLookPaths,
  });

  const openCommandPalette = useCallback(() => {
    setPaletteTrashPaths(null);
    setCommandPaletteOpen(true);
  }, []);

  const closeCommandPalette = useCallback(() => {
    setCommandPaletteOpen(false);
    setPaletteTrashPaths(null);
  }, []);

  const handleContextMenuTrashRequest = useCallback((paths: string[]) => {
    const filtered = paths.filter(Boolean);
    if (filtered.length === 0) return;
    setPaletteTrashPaths(filtered);
    setCommandPaletteOpen(true);
  }, []);

  const handleCopyText = useCallback(async (text: string): Promise<boolean> => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      return false;
    }
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      console.error('Failed to copy text to clipboard', err);
      return false;
    }
  }, []);

  const handleTogglePin = useCallback(
    (path: string) => {
      if (!path) return;
      const wasPinned = isPathPinned(pinnedItems, path);
      const next = togglePinnedItem(path);
      setPinnedItems(next);
      showToast(wasPinned ? '已取消首页置顶' : '已置顶到首页收藏');
    },
    [pinnedItems, showToast],
  );

  const checkPathPinned = useCallback(
    (path: string) => isPathPinned(pinnedItems, path),
    [pinnedItems],
  );

  const handleCopyImage = useCallback(
    async (path: string): Promise<boolean> => {
      if (!path || typeof invoke !== 'function') return false;
      try {
        await invoke('copy_image_to_clipboard', { path });
        showToast('已复制图片本体，可直接 ⌘V 粘贴到微信 / 飞书');
        return true;
      } catch (err) {
        console.error('Failed to copy image to clipboard', err);
        showToast('复制图片失败');
        return false;
      }
    },
    [showToast],
  );

  const handleCopyPaths = useCallback(
    async (paths: readonly string[]) => {
      const clean = paths.filter(Boolean);
      if (clean.length === 0) return;
      const ok = await handleCopyText(clean.join('\n'));
      if (ok) {
        showToast(clean.length === 1 ? '已复制文件路径' : `已复制 ${clean.length} 个文件路径`);
      }
    },
    [handleCopyText, showToast],
  );

  const {
    showContextMenu: showFilesContextMenu,
    showHeaderContextMenu: showFilesHeaderContextMenu,
  } = useContextMenu(
    autoFitColumns,
    toggleQuickLook,
    handleContextMenuTrashRequest,
    handleOpenPath,
    {
      onTogglePin: handleTogglePin,
      isPathPinned: checkPathPinned,
      onCopyImage: (path) => {
        void handleCopyImage(path);
      },
    },
  );

  const {
    showContextMenu: showEventsContextMenu,
    showHeaderContextMenu: showEventsHeaderContextMenu,
  } = useContextMenu(
    autoFitEventColumns,
    undefined,
    handleContextMenuTrashRequest,
    handleOpenPath,
    {
      onTogglePin: handleTogglePin,
      isPathPinned: checkPathPinned,
      onCopyImage: (path) => {
        void handleCopyImage(path);
      },
    },
  );

  const fdaPermission = useFullDiskAccessPermission();
  const fullDiskAccessStatus = fdaPermission.status;
  const isCheckingFullDiskAccess = fdaPermission.isChecking;
  const requestFullDiskAccessPermission = fdaPermission.requestPermission;
  const skippedForPersonalMode = Boolean(fdaPermission.skippedForPersonalMode);
  const skipToPersonalMode = fdaPermission.skipToPersonalMode;
  const reopenPermissionGuide = fdaPermission.reopenPermissionGuide;

  const focusSearchInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (!input) return;
      input.focus();
    });
  }, []);

  const focusAndSelectSearchInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
  }, []);

  useEffect(() => {
    focusAndSelectSearchInput();
  }, [focusAndSelectSearchInput]);

  const refreshSearchResults = useCallback(() => {
    queueSearch(currentQuery, { immediate: true });
  }, [currentQuery, queueSearch]);

  const {
    isPreferencesOpen,
    closePreferences,
    trayIconEnabled,
    setTrayIconEnabled,
    watchRoot,
    defaultWatchRoot,
    ignorePaths,
    defaultIgnorePaths,
    includePaths,
    defaultIncludePaths,
    preferencesResetToken,
    handleWatchConfigChange,
    handleResetPreferences,
  } = useAppPreferences({
    fullDiskAccessStatus,
    isCheckingFullDiskAccess,
    allowPersonalModeWithoutFda: skippedForPersonalMode,
    refreshSearchResults,
    i18n,
  });

  useEffect(() => {
    if (isPreferencesOpen) {
      refreshCacheInfo();
    }
  }, [isPreferencesOpen, refreshCacheInfo]);

  useEffect(() => {
    if (searchInputValue.trim().length > 0 && browseAllInEmptyQuery) {
      setBrowseAllInEmptyQuery(false);
    }
  }, [browseAllInEmptyQuery, searchInputValue]);

  const prevQuickHomeEnabledRef = useRef(searchPrefs.quickHomeEnabled);
  useEffect(() => {
    const wasEnabled = prevQuickHomeEnabledRef.current;
    prevQuickHomeEnabledRef.current = searchPrefs.quickHomeEnabled;
    if (
      wasEnabled &&
      !searchPrefs.quickHomeEnabled &&
      searchParams.query.trim() === '' &&
      (!searchParams.directoryScopeOpen || searchParams.directoryQuery.trim() === '')
    ) {
      queueSearch('', { immediate: true, force: true });
    }
  }, [
    queueSearch,
    searchParams.directoryQuery,
    searchParams.directoryScopeOpen,
    searchParams.query,
    searchPrefs.quickHomeEnabled,
  ]);

  const openResultByIndex = useCallback(
    (index: number) => {
      if (index < 0) return;
      if (effectiveViewMode === 'projects') {
        const groupedPath = projectQuickOpenPathsRef.current[index];
        if (groupedPath) {
          handleOpenPath(groupedPath);
        }
        return;
      }
      if (index >= effectiveResults.length) return;
      const cachedPath =
        effectiveViewMode === 'grid'
          ? gridResolvedItemsRef.current[index]?.path
          : virtualListRef.current?.getItem(index)?.path;
      if (cachedPath) {
        handleOpenPath(cachedPath);
        return;
      }
      const slabIndex = effectiveResults[index];
      if (slabIndex == null || typeof invoke !== 'function') return;
      void Promise.resolve(
        invoke<NodeInfoResponse[]>('get_nodes_info', {
          results: [slabIndex],
          includeIcons: false,
        }),
      )
        .then((nodes) => {
          const targetPath = nodes?.[0]?.path;
          if (targetPath) {
            handleOpenPath(targetPath);
          }
        })
        .catch(() => {});
    },
    [effectiveResults, effectiveViewMode, handleOpenPath],
  );

  const handleQuickLaunch = useCallback(() => {
    if (searchPrefs.launchInLauncherMode) {
      setLayoutMode('launcher');
    }
    if (searchPrefs.clearOnQuickLaunch) {
      if (activeTab === 'events') {
        setEventFilterQuery('');
      } else {
        submitFilesQuery('', { immediate: true });
      }
    }
  }, [
    activeTab,
    searchPrefs.clearOnQuickLaunch,
    searchPrefs.launchInLauncherMode,
    setEventFilterQuery,
    submitFilesQuery,
  ]);

  useAppWindowListeners({
    activeTab,
    searchInputRef,
    focusAndSelectSearchInput,
    onQuickLaunch: handleQuickLaunch,
    handleStatusUpdate,
    setLifecycleState,
    submitFilesQuery,
    setEventFilterQuery,
  });

  const isAiWorkbenchActive = ai.config.enabled && searchMode === 'ai' && activeTab === 'files';

  const navigateSelection = useStableEvent(moveSelection);
  const triggerQuickLook = useStableEvent(toggleQuickLook);

  useAppHotkeys({
    activeTab,
    disabled: isAiWorkbenchActive,
    activeRowIndex,
    selectedPaths,
    selectedIndicesRef,
    focusSearchInput,
    focusAndSelectSearchInput,
    clearSelection,
    navigateSelection,
    triggerQuickLook,
    onOpenPath: handleOpenPath,
  });

  useFilesTabEffects({
    activeTab,
    selectedIndices,
    activeRowIndex,
    closeQuickLook,
    updateQuickLook,
    clearSelection,
    resultsVersion: effectiveResultsVersion,
    virtualListRef,
    eventsPanelRef,
  });

  const displayState: DisplayState = (() => {
    if (!initialFetchCompleted) return 'loading';
    if (showLoadingUI) return 'loading';
    if (searchError) return 'error';
    if (results.length === 0) return 'empty';
    return 'results';
  })();

  const handleProtectedScopeNeedFda = useCallback(() => {
    reopenPermissionGuide();
    showToast('该聊天文件目录受 macOS 隐私保护，已为你打开置顶授权小窗与系统设置');
  }, [reopenPermissionGuide, showToast]);

  const showFullDiskAccessOverlay =
    fullDiskAccessStatus === 'denied' && !skippedForPersonalMode && !isAiWorkbenchActive;
  const showQuickHome =
    activeTab === 'files' &&
    searchPrefs.quickHomeEnabled &&
    !browseAllInEmptyQuery &&
    searchInputValue.trim() === '' &&
    (!directoryScopeOpen || directoryInputValue.trim() === '');
  showQuickHomeRef.current = showQuickHome;

  // Clear stale selection & grid cache whenever switching back to Quick Home so hidden items
  // from a previous search can never be opened or Quick Looked accidentally.
  useEffect(() => {
    if (showQuickHome) {
      clearSelection();
      setGridResolvedItems([]);
    }
  }, [clearSelection, showQuickHome]);

  // Fetch zero-I/O in-memory results summary (folder count + known total size) for status bar.
  useEffect(() => {
    if (
      activeTab !== 'files' ||
      showQuickHome ||
      displayState !== 'results' ||
      effectiveResults.length === 0 ||
      typeof invoke !== 'function'
    ) {
      resultsSummarySeqRef.current += 1;
      setResultsSummary(null);
      return;
    }

    const seq = resultsSummarySeqRef.current + 1;
    resultsSummarySeqRef.current = seq;
    void Promise.resolve(
      invoke<ResultsSummaryPayload>('get_results_summary', {
        results: effectiveResults,
      }),
    )
      .then((summary) => {
        if (resultsSummarySeqRef.current !== seq) return;
        if (summary && typeof summary.totalCount === 'number') {
          setResultsSummary(summary);
        }
      })
      .catch(() => {
        if (resultsSummarySeqRef.current === seq) {
          setResultsSummary(null);
        }
      });
  }, [activeTab, displayState, effectiveResults, effectiveResultsVersion, showQuickHome]);

  // Velo workspace global shortcuts, overlay isolation (P2-3), Cmd+1..9 quick open, Tab launcher expand, and grid keyboard nav.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isModalOverlayOpen = isPreferencesOpen || showFullDiskAccessOverlay;
    const isAnyOverlayOpen = isModalOverlayOpen || commandPaletteOpen;

    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      const key = event.key.toLowerCase();
      const isPlainMeta = event.metaKey && !event.ctrlKey && !event.altKey;
      const isQuickOpenDigit = !event.shiftKey && event.key >= '1' && event.key <= '9';
      const isTabSwitch =
        event.shiftKey &&
        (event.code === 'Digit1' ||
          event.code === 'Digit2' ||
          event.key === '1' ||
          event.key === '2' ||
          event.key === '!' ||
          event.key === '@');
      const isVeloGlobalShortcut =
        isPlainMeta &&
        ((key === 'k' && !event.shiftKey) ||
          (key === 'i' && !event.shiftKey) ||
          (key === 'm' && event.shiftKey) ||
          isQuickOpenDigit ||
          isTabSwitch);

      if (isModalOverlayOpen) {
        if (isVeloGlobalShortcut) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      if (commandPaletteOpen) {
        if (isPlainMeta && key === 'k' && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          closeCommandPalette();
          return;
        }
        if (
          isVeloGlobalShortcut ||
          (isPlainMeta && (key === 'f' || key === 'r' || key === 'o')) ||
          (isPlainMeta && key === 'c' && !isEditableElement(event.target))
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      // In Launcher HUD mode, pressing Tab smoothly expands into the full Workbench
      // (unless syntax suggestion popover is open and handling Tab completion).
      if (
        layoutMode === 'launcher' &&
        event.key === 'Tab' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !document.querySelector('.velo-suggest-popover')
      ) {
        event.preventDefault();
        event.stopPropagation();
        setLayoutMode('workbench');
        return;
      }

      if (isVeloGlobalShortcut) {
        if (isQuickOpenDigit) {
          if (activeTab !== 'files' || isAiWorkbenchActive) return;
          const idx = Number(event.key) - 1;
          if (showQuickHome) {
            const targetPath = quickHomeLaunchPaths[idx];
            if (!targetPath) return;
            event.preventDefault();
            event.stopPropagation();
            handleOpenPath(targetPath);
            return;
          }
          if (displayState !== 'results') return;
          if (effectiveViewMode === 'projects') {
            if (idx >= projectQuickOpenPathsRef.current.length) return;
          } else if (idx >= effectiveResults.length) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          openResultByIndex(idx);
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        if (key === 'k' && !event.shiftKey) {
          setPaletteTrashPaths(null);
          setCommandPaletteOpen(true);
        } else if (key === 'i' && !event.shiftKey) {
          setInspectorOpen((prev) => !prev);
        } else if (key === 'm' && event.shiftKey) {
          setLayoutMode((prev) => (prev === 'workbench' ? 'launcher' : 'workbench'));
        } else if (isTabSwitch) {
          const isFirst = event.code === 'Digit1' || event.key === '1' || event.key === '!';
          onTabChange(isFirst ? 'files' : 'events');
        }
        return;
      }

      // Enter opens selected results in ALL files result views (List / Launcher / Grid / Projects).
      if (
        activeTab === 'files' &&
        !isAiWorkbenchActive &&
        !showQuickHome &&
        displayState === 'results' &&
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableElement(event.target) &&
        !isInteractiveButton(event.target)
      ) {
        if (selectedPaths.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          selectedPaths.forEach((p) => handleOpenPath(p));
        }
        return;
      }

      // Grid & Projects-mode keyboard navigation (P1-3 / P1-7) — works independently of unmounted VirtualList.
      if (
        activeTab === 'files' &&
        !isAiWorkbenchActive &&
        !showQuickHome &&
        displayState === 'results' &&
        (effectiveViewMode === 'grid' || effectiveViewMode === 'projects') &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableElement(event.target) &&
        !isInteractiveButton(event.target)
      ) {
        const itemCount = gridResolvedItemsRef.current.length;
        if (itemCount === 0) return;

        const isSpace = event.code === 'Space' || event.key === ' ';
        if (isSpace) {
          if (selectedPaths.length > 0 && !event.repeat) {
            event.preventDefault();
            event.stopPropagation();
            triggerQuickLook();
          }
          return;
        }

        if (
          effectiveViewMode === 'grid' &&
          (event.key === 'ArrowLeft' ||
            event.key === 'ArrowRight' ||
            event.key === 'ArrowUp' ||
            event.key === 'ArrowDown')
        ) {
          event.preventDefault();
          event.stopPropagation();
          const cols = computeGridColumns();
          let delta = 0;
          if (event.key === 'ArrowLeft') delta = -1;
          else if (event.key === 'ArrowRight') delta = 1;
          else if (event.key === 'ArrowUp') delta = -cols;
          else if (event.key === 'ArrowDown') delta = cols;

          if (
            event.key === 'ArrowUp' &&
            !event.shiftKey &&
            activeRowIndex !== null &&
            activeRowIndex < cols
          ) {
            clearSelection();
            focusSearchInput();
            return;
          }

          let nextIndex: number;
          if (activeRowIndex === null) {
            nextIndex = delta > 0 ? 0 : itemCount - 1;
          } else {
            nextIndex = Math.min(Math.max(activeRowIndex + delta, 0), itemCount - 1);
          }

          handleRowSelect(nextIndex, {
            isShift: event.shiftKey,
            isMeta: false,
            isCtrl: false,
          });
        }
      }
    };

    // Runs after React's delegated #root handlers (so CommandPalette keeps Escape/Arrow nav)
    // and before window-level useAppHotkeys.
    const onDocumentBubbleKeyDown = (event: KeyboardEvent) => {
      if (!isAnyOverlayOpen) return;
      const key = event.key.toLowerCase();
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === ' ' ||
        event.code === 'Space' ||
        (event.metaKey && (key === 'r' || key === 'o' || key === 'c' || key === 'f'))
      ) {
        event.stopPropagation();
      }
    };

    window.addEventListener('keydown', onCaptureKeyDown, true);
    document.addEventListener('keydown', onDocumentBubbleKeyDown);
    return () => {
      window.removeEventListener('keydown', onCaptureKeyDown, true);
      document.removeEventListener('keydown', onDocumentBubbleKeyDown);
    };
  }, [
    activeRowIndex,
    activeTab,
    clearSelection,
    closeCommandPalette,
    commandPaletteOpen,
    displayState,
    effectiveResults.length,
    effectiveViewMode,
    focusSearchInput,
    handleOpenPath,
    handleRowSelect,
    isAiWorkbenchActive,
    isPreferencesOpen,
    layoutMode,
    onTabChange,
    openResultByIndex,
    quickHomeLaunchPaths,
    selectedPaths,
    showFullDiskAccessOverlay,
    showQuickHome,
    triggerQuickLook,
  ]);

  const onToggleCaseSensitive = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const nextValue = event.target.checked;
      updateSearchParams({ caseSensitive: nextValue });
    },
    [updateSearchParams],
  );

  const toggleDirectoryScope = useCallback(() => {
    queueDirectoryScopeOpen(!directoryScopeOpen);
  }, [directoryScopeOpen, queueDirectoryScopeOpen]);

  const handleHorizontalSync = useCallback((scrollLeft: number) => {
    if (headerRef.current) {
      headerRef.current.scrollLeft = scrollLeft;
    }
  }, []);

  const selectedIndexSet = useMemo(() => new Set(selectedIndices), [selectedIndices]);

  const handleRowContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, path: string, rowIndex: number) => {
      const isRowSelected = selectedIndexSet.has(rowIndex);
      if (!isRowSelected) {
        selectSingleRow(rowIndex);
      }
      const targetPaths = isRowSelected && selectedPaths.length > 0 ? selectedPaths : [path];
      showFilesContextMenu(event, targetPaths);
    },
    [selectedIndexSet, selectedPaths, selectSingleRow, showFilesContextMenu],
  );

  const handleEventsContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>, path: string) => {
      showEventsContextMenu(event, [path]);
    },
    [showEventsContextMenu],
  );

  const handleApplyQueryFromBar = useCallback(
    (nextQuery: string, options?: { directoryQuery?: string }) => {
      if (activeTab !== 'files') {
        onTabChange('files');
      }
      if (options !== undefined) {
        const nextDir = options.directoryQuery?.trim() ?? '';
        applyQueryAndDirectory(nextQuery, nextDir, { immediate: true });
      } else {
        submitFilesQuery(nextQuery, { immediate: true });
      }
    },
    [activeTab, applyQueryAndDirectory, onTabChange, submitFilesQuery],
  );

  const handleScopeDirectory = useCallback(
    (directoryPath: string) => {
      if (activeTab !== 'files') {
        onTabChange('files');
      }
      const formatted = formatDirectoryScopeQuery(directoryPath);
      applyDirectoryScope(formatted, { immediate: true });
      focusSearchInput();
    },
    [activeTab, applyDirectoryScope, focusSearchInput, onTabChange],
  );

  const handleSaveSearch = useCallback(
    (name: string) => {
      const trimmedName = name.trim();
      if (!trimmedName) return;
      const scopedDir = directoryScopeOpen ? directoryQuery.trim() : '';
      const entry: SavedSearch = {
        id: `saved-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: trimmedName,
        query: searchParams.query,
        directoryQuery: scopedDir.length > 0 ? scopedDir : undefined,
      };
      setSavedSearches((prev) => {
        const next = [entry, ...prev];
        saveSavedSearches(next);
        return next;
      });
    },
    [directoryQuery, directoryScopeOpen, searchParams.query],
  );

  const handleDeleteSavedSearch = useCallback((id: string) => {
    setSavedSearches((prev) => {
      const next = prev.filter((item) => item.id !== id);
      saveSavedSearches(next);
      return next;
    });
  }, []);

  const handleRevealInFinder = useCallback((path: string) => {
    void invoke('open_in_finder', { path });
  }, []);

  const handleOpenInTerminal = useCallback((path: string) => {
    void invoke('open_in_terminal', { path }).catch((err) => {
      console.error('Failed to open in terminal', err);
    });
  }, []);

  const handleOpenInEditor = useCallback((path: string, editorId: string) => {
    void invoke('open_in_editor', { path, editor: editorId }).catch((err) => {
      console.error('Failed to open in editor', err);
    });
  }, []);

  const handleCopyFiles = useCallback((paths: readonly string[]) => {
    if (paths.length === 0) return;
    void invoke('copy_files_to_clipboard', { paths: [...paths] }).catch((err) => {
      console.error('Failed to copy files', err);
    });
  }, []);

  const handleTrashFiles = useCallback(async (paths: readonly string[]): Promise<TrashResult> => {
    const res = await invoke<TrashResult>('move_to_trash', { paths: [...paths] });
    if (res?.trashed?.length) {
      setFrecencyRecords(removeFrecencyPaths(res.trashed));
      setPinnedItems(removePinnedPaths(res.trashed));
    }
    return res;
  }, []);

  const handleTrashed = useCallback(() => {
    clearSelection();
    refreshSearchResults();
  }, [clearSelection, refreshSearchResults]);

  const handleQuickLaunchShortcutChange = useCallback(
    async (shortcut: string) => {
      const result = await updateQuickLaunchShortcut(shortcut);
      if (result.ok) {
        setQuickLaunchShortcut(result.shortcut);
        void import('./tray')
          .then(({ refreshTrayMenu }) => refreshTrayMenu())
          .catch(() => {});
      }
      return result;
    },
    [setQuickLaunchShortcut],
  );

  const handleResetAllPreferences = useCallback(() => {
    handleResetPreferences();
    resetSearchPrefs();
    setLayoutMode('workbench');
    setViewMode('list');
    void updateQuickLaunchShortcut(defaultSearchPrefs.quickLaunchShortcut).then((res) => {
      if (res.ok) {
        void import('./tray')
          .then(({ refreshTrayMenu }) => refreshTrayMenu())
          .catch(() => {});
      }
    });
  }, [defaultSearchPrefs.quickLaunchShortcut, handleResetPreferences, resetSearchPrefs]);

  const handleTrySyntaxExample = useCallback(
    (exampleQuery: string) => {
      closePreferences();
      handleApplyQueryFromBar(exampleQuery, { directoryQuery: '' });
      focusSearchInput();
    },
    [closePreferences, focusSearchInput, handleApplyQueryFromBar],
  );

  const handleColdRebuildCache = useCallback(async () => {
    if (typeof invoke !== 'function') return;
    await invoke('rebuild_cache_cold');
    refreshCacheInfo();
    refreshSearchResults();
  }, [refreshCacheInfo, refreshSearchResults]);

  const handleSetTheme = useCallback((next: ThemePreference) => {
    setThemePreference(next);
    persistThemePreference(next);
    applyThemePreference(next);
  }, []);

  const handleClosePreferences = useCallback(() => {
    setPreferencesInitialSection(undefined);
    closePreferences();
  }, [closePreferences]);

  const handleOpenAiSettings = useCallback(() => {
    setPreferencesInitialSection('ai');
    openPreferences();
  }, []);

  const handleSearchModeChange = useCallback(
    (nextMode: 'fast' | 'ai') => {
      if (nextMode === 'ai') {
        if (!ai.config.enabled) return;
        if (layoutMode === 'launcher') {
          setLayoutMode('workbench');
        }
        clearSelection();
        closeQuickLook();
        setSearchMode('ai');
      } else {
        closeQuickLook();
        setSearchMode('fast');
        setAiInitialSimilarPath(null);
        focusSearchInput();
      }
    },
    [ai.config.enabled, clearSelection, closeQuickLook, focusSearchInput, layoutMode],
  );

  const handleFindSimilarFromPreview = useCallback(
    (targetPath: string) => {
      if (!ai.config.enabled || !targetPath) return;
      if (layoutMode === 'launcher') {
        setLayoutMode('workbench');
      }
      clearSelection();
      closeQuickLook();
      setAiInitialSimilarPath(targetPath);
      setSearchMode('ai');
    },
    [ai.config.enabled, clearSelection, closeQuickLook, layoutMode],
  );

  const handleAiSearch = useCallback(
    async (req: AiSearchRequest) => {
      await ai.runSearch(req);
    },
    [ai.runSearch],
  );

  const handleAiBrowseAssets = useCallback(
    async (req: AiBrowseRequest) => {
      await ai.browseAssets(req);
    },
    [ai.browseAssets],
  );

  const handleAiRefreshInsights = useCallback(async () => {
    await ai.getLibraryInsights();
  }, [ai.getLibraryInsights]);

  const handleAiLoadClusters = useCallback(
    async (req: AiClusterRequest) => {
      await ai.getSimilarClusters(req);
    },
    [ai.getSimilarClusters],
  );

  const handleAiLoadVisualMap = useCallback(
    async (req: AiVisualMapRequest) => {
      await ai.getVisualMap(req);
    },
    [ai.getVisualMap],
  );

  const handleAiRetryFailed = useCallback(async () => {
    const reset = await ai.retryFailed();
    if (reset > 0) {
      showToast(`已重新排队 ${reset} 个失败文件`);
    }
  }, [ai.retryFailed, showToast]);

  const handleAiFindSimilar = useCallback(
    async (targetPath: string, opts?: { colorHex?: string | null; limit?: number }) => {
      await ai.findSimilar(targetPath, opts);
    },
    [ai.findSimilar],
  );

  const handleAiSearchByImageFile = useCallback(
    async (
      file: File,
      opts?: {
        colorHex?: string | null;
        colorTolerance?: number | null;
        modalities?: FileModality[];
        limit?: number;
      },
    ) => {
      await ai.searchByImageFile(file, opts);
    },
    [ai.searchByImageFile],
  );

  const handleAiSearchClipboardImage = useCallback(
    async (opts?: { limit?: number; colorHex?: string | null }) => {
      await ai.searchClipboardImage(opts);
    },
    [ai.searchClipboardImage],
  );

  const handleAiQuickLook = useCallback(async (hit: AiSearchHit) => {
    if (!hit.path || typeof invoke !== 'function') return;
    try {
      await invoke('toggle_quicklook', { items: [{ path: hit.path }] });
    } catch (err) {
      console.error('Failed to toggle Quick Look for AI hit', err);
    }
  }, []);

  const handleAiCopyImage = useCallback(
    async (hit: AiSearchHit) => {
      await handleCopyImage(hit.path);
    },
    [handleCopyImage],
  );

  const handleAiRevealInFinder = useCallback(
    (hit: AiSearchHit) => {
      handleRevealInFinder(hit.path);
    },
    [handleRevealInFinder],
  );

  const aiSettingsSectionProps: AiSettingsSectionProps = useMemo(
    () => ({
      config: ai.config,
      status: ai.status,
      downloadProgress: ai.downloadProgress,
      indexProgress: ai.indexProgress,
      error: ai.error,
      onClearError: ai.clearError,
      onToggleEnabled: async (enabled) => {
        await ai.setEnabled(enabled);
      },
      onUpdateConfig: async (patch) => {
        await ai.updateConfig(patch);
      },
      onRefreshStatus: async () => {
        await ai.refreshStatus();
      },
      onDownloadModels: async (opts) => {
        await ai.downloadModels(opts);
      },
      onCancelDownload: ai.cancelDownload,
      onDeleteModels: ai.deleteModels,
      onImportModels: ai.importModels,
      onOpenModelsDir: ai.openModelsDir,
      onPickFolders: ai.pickFolders,
      onStartIndex: ai.startIndex,
      onPauseIndex: ai.pauseIndex,
      onResumeIndex: ai.resumeIndex,
      onCancelIndex: ai.cancelIndex,
      onClearIndex: ai.clearIndex,
    }),
    [ai],
  );

  const renderRow = useCallback(
    (rowIndex: number, item: SearchResultItem | undefined, rowStyle: CSSProperties) => {
      if (!item) {
        return (
          <div
            key={`placeholder-${rowIndex}`}
            className="row columns row-loading"
            style={{ ...rowStyle, width: 'var(--columns-total)' }}
          />
        );
      }

      return (
        <FileRow
          key={item.path}
          rowIndex={rowIndex}
          item={item}
          style={{ ...rowStyle, width: 'var(--columns-total)' }}
          isSelected={selectedIndexSet.has(rowIndex)}
          selectedPathsForDrag={selectedPaths}
          caseInsensitive={!caseSensitive}
          highlightTerms={highlightTerms}
          quickOpenIndex={rowIndex < 9 ? rowIndex + 1 : undefined}
          onContextMenu={handleRowContextMenu}
          onSelect={handleRowSelect}
          onOpen={handleOpenPath}
        />
      );
    },
    [
      handleOpenPath,
      handleRowContextMenu,
      handleRowSelect,
      highlightTerms,
      caseSensitive,
      selectedIndexSet,
      selectedPaths,
    ],
  );

  const searchErrorMessage =
    typeof searchError === 'string' ? searchError : (searchError?.message ?? null);

  const containerStyle = useMemo(
    () =>
      ({
        '--w-filename': `${colWidths.filename}px`,
        '--w-path': `${colWidths.path}px`,
        '--w-size': `${colWidths.size}px`,
        '--w-modified': `${colWidths.modified}px`,
        '--w-created': `${colWidths.created}px`,
        '--w-event-flags': `${eventColWidths.event}px`,
        '--w-event-name': `${eventColWidths.name}px`,
        '--w-event-path': `${eventColWidths.path}px`,
        '--w-event-time': `${eventColWidths.time}px`,
        '--columns-events-total': `${
          eventColWidths.event + eventColWidths.name + eventColWidths.path + eventColWidths.time
        }px`,
      }) as CSSProperties,
    [colWidths, eventColWidths],
  );

  const overlayStatusMessage = isCheckingFullDiskAccess
    ? t('app.fullDiskAccess.status.checking')
    : t('app.fullDiskAccess.status.disabled');
  const caseSensitiveLabel = t('search.options.caseSensitive');
  const directoryScopeLabel = t('search.options.directoryScope');
  const searchPlaceholder =
    activeTab === 'events' ? t('search.placeholder.events') : t('search.placeholder.files');
  const directorySearchPlaceholder = t('search.placeholder.directory');
  const searchAriaLabel = t('search.aria.searchInput');
  const permissionSteps = [
    t('app.fullDiskAccess.steps.one'),
    t('app.fullDiskAccess.steps.two'),
    t('app.fullDiskAccess.steps.three'),
  ];
  const openSettingsLabel = t('app.fullDiskAccess.openSettings');
  const resultsContainerClassName = `results-container${
    isSearchFocused ? ' results-container--search-focused' : ''
  }`;
  const mainContainerClassName = `container${
    layoutMode === 'launcher' ? ' container--launcher' : ''
  }`;
  const showInspector =
    !isAiWorkbenchActive &&
    activeTab === 'files' &&
    !showQuickHome &&
    layoutMode === 'workbench' &&
    inspectorOpen;
  const activePreviewPath = selectedPaths.length > 0 ? selectedPaths[0] : null;
  const isPrimarySelectedPinned = activePreviewPath
    ? isPathPinned(pinnedItems, activePreviewPath)
    : false;
  const canFindSimilarFromPreview =
    ai.config.enabled && Boolean(ai.status?.media_model_ready);
  const handleBrowseAllFiles = useCallback(() => {
    setBrowseAllInEmptyQuery(true);
    queueSearch('', { immediate: true, force: true });
  }, [queueSearch]);
  const effectiveRowHeight = layoutMode === 'launcher' ? 38 : ROW_HEIGHT;

  return (
    <>
      <main
        className={mainContainerClassName}
        aria-hidden={showFullDiskAccessOverlay || isPreferencesOpen}
      >
        <div className="velo-header-stack">
          <div className="velo-titlebar" data-tauri-drag-region="">
            {isAiWorkbenchActive ? (
              <div className="velo-ai-titlebar-bar" data-tauri-drag-region="">
                <div className="velo-ai-titlebar-bar__left">
                  <div
                    className="velo-ai-mode-switch"
                    role="tablist"
                    aria-label="搜索模式切换"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={false}
                      className="velo-ai-mode-switch__btn"
                      onClick={() => handleSearchModeChange('fast')}
                    >
                      极速文件名
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={true}
                      className="velo-ai-mode-switch__btn is-active"
                      onClick={() => handleSearchModeChange('ai')}
                    >
                      AI 多模态
                    </button>
                  </div>
                  <span className="velo-ai-titlebar-bar__caption">
                    EmbeddingGemma 2 本地多模态工作台
                  </span>
                </div>
                <div className="velo-ai-titlebar-bar__right">
                  <button
                    type="button"
                    className="velo-btn velo-btn--ghost velo-btn--xs"
                    onClick={handleOpenAiSettings}
                  >
                    AI 设置
                  </button>
                </div>
              </div>
            ) : (
              <SearchBar
                inputRef={searchInputRef}
                placeholder={searchPlaceholder}
                ariaLabel={searchAriaLabel}
                value={searchInputValue}
                onChange={onQueryChange}
                onKeyDown={onSearchInputKeyDown}
                directoryScopeEnabled={activeTab === 'files'}
                directoryScopeOpen={directoryScopeOpen}
                directoryScopeLabel={directoryScopeLabel}
                directoryPlaceholder={directorySearchPlaceholder}
                directoryValue={directoryInputValue}
                onToggleDirectoryScope={toggleDirectoryScope}
                onDirectoryChange={onDirectoryQueryChange}
                onDirectoryKeyDown={onDirectoryInputKeyDown}
                caseSensitive={caseSensitive}
                onToggleCaseSensitive={onToggleCaseSensitive}
                caseSensitiveLabel={caseSensitiveLabel}
                onFocus={handleSearchFocus}
                onBlur={handleSearchBlur}
                syntaxSuggestionsEnabled={activeTab === 'files'}
                onApplyQueryValue={(nextVal) => submitFilesQuery(nextVal)}
                onOpenCommandPalette={openCommandPalette}
                showAiModeToggle={ai.config.enabled && activeTab === 'files'}
                searchMode={searchMode}
                onSearchModeChange={handleSearchModeChange}
              />
            )}
          </div>
          {activeTab === 'files' && !isAiWorkbenchActive ? (
            <VeloFilterBar
              query={searchInputValue}
              directoryQuery={directoryInputValue}
              layoutMode={layoutMode}
              viewMode={viewMode}
              inspectorOpen={inspectorOpen}
              savedSearches={savedSearches}
              quickScopes={quickScopes}
              onScopeDirectory={handleScopeDirectory}
              onApplyQuery={handleApplyQueryFromBar}
              onSaveSearch={handleSaveSearch}
              onDeleteSavedSearch={handleDeleteSavedSearch}
              onViewModeChange={setViewMode}
              onToggleInspector={() => setInspectorOpen((prev) => !prev)}
              onToggleLayoutMode={() =>
                setLayoutMode((prev) => (prev === 'workbench' ? 'launcher' : 'workbench'))
              }
              onOpenCommandPalette={openCommandPalette}
              cleanModeEnabled={searchPrefs.cleanModeEnabled}
              noiseHiddenCount={noiseHiddenCount}
              onToggleCleanMode={() => setCleanModeEnabled(!searchPrefs.cleanModeEnabled)}
            />
          ) : null}
          {updater.updateInfo &&
          dismissedUpdateVersion !== updater.updateInfo.version &&
          (updater.status === 'available' ||
            updater.status === 'downloading' ||
            updater.status === 'ready' ||
            updater.status === 'error') ? (
            <div className="velo-update-banner" role="status">
              <span className="velo-fda-banner__text">
                <span>
                  {updater.status === 'downloading'
                    ? `正在下载 Velo v${updater.updateInfo.version}（${updater.progress}%）…`
                    : updater.status === 'ready'
                      ? `Velo v${updater.updateInfo.version} 已就绪，正在重启…`
                      : updater.status === 'error'
                        ? `更新下载失败：${updater.error || '请稍后重试'}`
                        : `发现 Velo 新版本 v${updater.updateInfo.version}，可一键安全升级`}
                </span>
              </span>
              <span className="velo-update-banner__actions">
                {updater.status === 'available' || updater.status === 'error' ? (
                  <>
                    <button
                      type="button"
                      className="velo-fda-banner__action"
                      onClick={() => void updater.installAndRelaunch()}
                    >
                      {updater.status === 'error' ? '重试更新' : '立即更新'}
                    </button>
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() =>
                        setDismissedUpdateVersion(updater.updateInfo?.version ?? null)
                      }
                    >
                      稍后
                    </button>
                  </>
                ) : null}
              </span>
            </div>
          ) : null}
        </div>

        <div className="velo-workbench-body">
          {isAiWorkbenchActive ? (
            <div className="velo-ai-workbench-host">
              <Suspense fallback={null}>
                <LazyAiWorkbenchShell
                  config={ai.config}
                  status={ai.status}
                  searchResponse={ai.searchResponse}
                  browseResponse={ai.browseResponse}
                  insights={ai.insights}
                  clustersResponse={ai.clustersResponse}
                  visualMapResponse={ai.visualMapResponse}
                  indexProgress={ai.indexProgress}
                  isSearching={ai.isSearching}
                  isBrowsing={ai.isBrowsing}
                  isLoadingInsights={ai.isLoadingInsights}
                  isLoadingClusters={ai.isLoadingClusters}
                  isLoadingMap={ai.isLoadingMap}
                  isRetryingFailed={ai.isRetryingFailed}
                  error={ai.error}
                  onClearError={ai.clearError}
                  onSearch={handleAiSearch}
                  onBrowseAssets={handleAiBrowseAssets}
                  onRefreshInsights={handleAiRefreshInsights}
                  onLoadClusters={handleAiLoadClusters}
                  onLoadVisualMap={handleAiLoadVisualMap}
                  onRetryFailed={handleAiRetryFailed}
                  onFindSimilar={handleAiFindSimilar}
                  onSearchByImageFile={handleAiSearchByImageFile}
                  onSearchClipboardImage={handleAiSearchClipboardImage}
                  onOpenHit={ai.openHit}
                  onQuickLook={handleAiQuickLook}
                  onCopyImage={handleAiCopyImage}
                  onRevealInFinder={handleAiRevealInFinder}
                  onSaveAnnotation={async (path, payload) =>
                    Boolean(await ai.setAnnotation(path, payload))
                  }
                  onBatchAddTag={ai.batchAddTag}
                  onOpenAiSettings={handleOpenAiSettings}
                  onStartIndex={ai.startIndex}
                  onPauseIndex={ai.pauseIndex}
                  onResumeIndex={ai.resumeIndex}
                  initialSimilarPath={aiInitialSimilarPath}
                />
              </Suspense>
            </div>
          ) : (
            <>
              <div className="velo-workbench-main">
                <div className={resultsContainerClassName} style={containerStyle}>
                  {activeTab === 'events' ? (
                    <FSEventsPanel
                      ref={eventsPanelRef}
                      events={filteredEvents}
                      onResizeStart={onEventResizeStart}
                      onContextMenu={handleEventsContextMenu}
                      onHeaderContextMenu={showEventsHeaderContextMenu}
                      searchQuery={eventFilterQuery}
                      caseInsensitive={!caseSensitive}
                    />
                  ) : showQuickHome ? (
                    <QuickHomePanel
                      recentFiles={recentFiles}
                      pinnedItems={pinnedItems}
                      quickScopes={quickScopes}
                      savedSearches={savedSearches}
                      scannedFiles={scannedFiles}
                      onOpenFile={handleOpenPath}
                      onRevealInFinder={handleRevealInFinder}
                      onScopeDirectory={handleScopeDirectory}
                      onApplyPreset={(q, dir) =>
                        handleApplyQueryFromBar(q, { directoryQuery: dir })
                      }
                      onBrowseAllFiles={handleBrowseAllFiles}
                      onTogglePin={handleTogglePin}
                      fullDiskAccessStatus={fullDiskAccessStatus}
                      onOpenFullDiskAccessGuide={handleProtectedScopeNeedFda}
                    />
                  ) : (
                    <FilesTabContent
                      headerRef={headerRef}
                      onResizeStart={onResizeStart}
                      onHeaderContextMenu={showFilesHeaderContextMenu}
                      displayState={displayState}
                      searchErrorMessage={searchErrorMessage}
                      currentQuery={currentQuery}
                      currentDirectoryQuery={currentDirectoryQuery}
                      virtualListRef={virtualListRef}
                      results={effectiveResults}
                      dataResultsVersion={resultsVersion}
                      displayedResultsVersion={effectiveResultsVersion}
                      rowHeight={effectiveRowHeight}
                      overscan={OVERSCAN_ROW_COUNT}
                      renderRow={renderRow}
                      onScrollSync={handleHorizontalSync}
                      sortState={sortState}
                      onSortToggle={handleSortToggle}
                      sortDisabled={sortButtonsDisabled}
                      sortDisabledTooltip={sortDisabledTooltip}
                      viewMode={layoutMode === 'launcher' ? 'list' : viewMode}
                      hideColumnHeader={layoutMode === 'launcher'}
                      selectedIndices={selectedIndexSet}
                      activeIndex={activeRowIndex}
                      selectedPathsForDrag={selectedPaths}
                      onGridSelect={handleRowSelect}
                      onGridOpen={handleOpenPath}
                      onGridContextMenu={handleRowContextMenu}
                      onGridItemsResolved={setGridResolvedItems}
                      deferGridFetch={isSmartRankingPending}
                      onScopeDirectory={handleScopeDirectory}
                      onOpenInTerminal={handleOpenInTerminal}
                      onCopyPaths={(paths) => void handleCopyPaths(paths)}
                      onProjectQuickOpenPathsChange={handleProjectQuickOpenPathsChange}
                    />
                  )}
                </div>
              </div>
              {showInspector ? (
                <PreviewInspector
                  path={activePreviewPath}
                  editors={availableEditors}
                  onClose={() => setInspectorOpen(false)}
                  onOpen={handleOpenPath}
                  onQuickLook={() => void toggleQuickLook()}
                  onRevealInFinder={handleRevealInFinder}
                  onOpenInEditor={handleOpenInEditor}
                  onOpenInTerminal={handleOpenInTerminal}
                  onCopyPath={handleCopyText}
                  onScopeDirectory={handleScopeDirectory}
                  onTrash={handleTrashFiles}
                  onTrashed={handleTrashed}
                  isPinned={isPrimarySelectedPinned}
                  onTogglePin={handleTogglePin}
                  onCopyImage={handleCopyImage}
                  onFindSimilarImage={
                    canFindSimilarFromPreview ? handleFindSimilarFromPreview : undefined
                  }
                />
              ) : null}
            </>
          )}
        </div>

        {layoutMode === 'launcher' ? (
          <div className="velo-launcher-hints" role="note" aria-label="快捷键提示">
            <span className="velo-launcher-hints__item">
              <kbd>↵</kbd> 打开
            </span>
            <span className="velo-launcher-hints__item">
              <kbd>Space</kbd> 预览
            </span>
            <span className="velo-launcher-hints__item">
              <kbd>⌘1–9</kbd> 直达
            </span>
            <span className="velo-launcher-hints__item">
              <kbd>⌘R</kbd> 访达
            </span>
            <span className="velo-launcher-hints__item">
              <kbd>Tab</kbd> 展开工作台
            </span>
            <span className="velo-launcher-hints__item">
              <kbd>Esc</kbd> 隐身
            </span>
          </div>
        ) : isAiWorkbenchActive ? (
          <div className="velo-ai-footer-bar" role="status" data-testid="ai-footer-bar">
            <div className="velo-ai-footer-bar__left">
              <span
                className={`velo-ai-badge__dot${
                  ai.indexProgress?.is_indexing || ai.status?.is_indexing ? ' is-indexing' : ''
                }`}
                aria-hidden="true"
                style={{
                  background:
                    ai.indexProgress?.is_indexing || ai.status?.is_indexing
                      ? '#f59e0b'
                      : '#22c55e',
                }}
              />
              <span>
                {ai.indexProgress?.is_indexing || ai.status?.is_indexing
                  ? '正在索引…'
                  : 'AI 工作台就绪'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                已索引 {(ai.status?.stats.indexed_files ?? ai.insights?.indexed_files ?? 0).toLocaleString()} 项 ·{' '}
                {(ai.status?.stats.vector_count ?? ai.insights?.vector_count ?? 0).toLocaleString()} 向量
              </span>
            </div>
            <div className="velo-ai-footer-bar__right">
              <span className="velo-ai-footer-bar__hints">
                ⌘V 以图搜图 · Space 快速预览 · ⌘点击多选对比
              </span>
              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-btn--xs"
                onClick={() => handleSearchModeChange('fast')}
              >
                返回极速文件名
              </button>
            </div>
          </div>
        ) : (
          <StatusBar
            scannedFiles={scannedFiles}
            processedEvents={processedEvents}
            lifecycleState={lifecycleState}
            searchDurationMs={durationMs}
            resultCount={resultCount}
            resultsSummary={resultsSummary}
            activeTab={activeTab}
            onTabChange={onTabChange}
            onRequestRescan={requestRescan}
            rescanErrorCount={rescanErrors}
          />
        )}
      </main>

      {commandPaletteOpen ? (
        <Suspense fallback={null}>
          <LazyCommandPalette
            open={commandPaletteOpen}
            onClose={closeCommandPalette}
            selectedPaths={activeSelectedPaths}
            initialTrashConfirmPaths={paletteTrashPaths}
            editors={availableEditors}
            viewMode={viewMode}
            layoutMode={layoutMode}
            inspectorOpen={inspectorOpen}
            themePreference={themePreference}
            savedSearches={savedSearches}
            currentQuery={searchInputValue}
            onOpenFiles={(paths) => paths.forEach((p) => handleOpenPath(p))}
            onQuickLook={() => void toggleQuickLook()}
            onRevealInFinder={handleRevealInFinder}
            onOpenInTerminal={handleOpenInTerminal}
            onOpenInEditor={handleOpenInEditor}
            onCopyFiles={handleCopyFiles}
            onCopyText={handleCopyText}
            onCopyImage={(path) => void handleCopyImage(path)}
            isPrimarySelectedPinned={isPrimarySelectedPinned}
            onTogglePin={handleTogglePin}
            cleanModeEnabled={searchPrefs.cleanModeEnabled}
            onToggleCleanMode={() => setCleanModeEnabled(!searchPrefs.cleanModeEnabled)}
            onTrashFiles={handleTrashFiles}
            onTrashed={handleTrashed}
            onToggleLayoutMode={() =>
              setLayoutMode((prev) => (prev === 'workbench' ? 'launcher' : 'workbench'))
            }
            onToggleViewMode={() =>
              setViewMode((prev) =>
                prev === 'list' ? 'grid' : prev === 'grid' ? 'projects' : 'list',
              )
            }
            onToggleInspector={() => setInspectorOpen((prev) => !prev)}
            onSetTheme={handleSetTheme}
            onApplyPreset={(q, dir) => handleApplyQueryFromBar(q, { directoryQuery: dir })}
            onSaveCurrentSearch={handleSaveSearch}
            onRequestRescan={requestRescan}
            onOpenPreferences={openPreferences}
          />
        </Suspense>
      ) : null}

      {isPreferencesOpen ? (
        <Suspense fallback={null}>
          <LazyPreferencesOverlay
            open={isPreferencesOpen}
            onClose={handleClosePreferences}
            initialSection={preferencesInitialSection}
            aiSectionProps={aiSettingsSectionProps}
            sortThreshold={sortThreshold}
            defaultSortThreshold={DEFAULT_SORTABLE_RESULT_THRESHOLD}
            onSortThresholdChange={setSortThreshold}
            trayIconEnabled={trayIconEnabled}
            onTrayIconEnabledChange={setTrayIconEnabled}
            watchRoot={watchRoot ?? defaultWatchRoot}
            defaultWatchRoot={defaultWatchRoot}
            onWatchConfigChange={handleWatchConfigChange}
            ignorePaths={ignorePaths}
            defaultIgnorePaths={defaultIgnorePaths}
            includePaths={includePaths}
            defaultIncludePaths={defaultIncludePaths}
            onReset={handleResetAllPreferences}
            themeResetToken={preferencesResetToken}
            pinyinEnabled={searchPrefs.pinyinEnabled}
            onPinyinEnabledChange={setPinyinEnabled}
            hideOnOpen={searchPrefs.hideOnOpen}
            onHideOnOpenChange={setHideOnOpen}
            clearOnQuickLaunch={searchPrefs.clearOnQuickLaunch}
            onClearOnQuickLaunchChange={setClearOnQuickLaunch}
            preferredEditor={searchPrefs.preferredEditor}
            onPreferredEditorChange={setPreferredEditor}
            availableEditors={availableEditors}
            layoutMode={layoutMode}
            onLayoutModeChange={setLayoutMode}
            launchInLauncherMode={searchPrefs.launchInLauncherMode}
            onLaunchInLauncherModeChange={setLaunchInLauncherMode}
            cleanModeEnabled={searchPrefs.cleanModeEnabled}
            onCleanModeEnabledChange={setCleanModeEnabled}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            quickLaunchShortcut={searchPrefs.quickLaunchShortcut}
            defaultQuickLaunchShortcut={defaultSearchPrefs.quickLaunchShortcut}
            onQuickLaunchShortcutChange={handleQuickLaunchShortcutChange}
            scannedFiles={scannedFiles}
            lifecycleState={lifecycleState}
            onRequestRescan={requestRescan}
            onTrySyntaxExample={handleTrySyntaxExample}
            smartRankingEnabled={searchPrefs.smartRankingEnabled}
            onSmartRankingEnabledChange={setSmartRankingEnabled}
            quickHomeEnabled={searchPrefs.quickHomeEnabled}
            onQuickHomeEnabledChange={setQuickHomeEnabled}
            cacheInfo={cacheInfo}
            onRefreshCacheInfo={refreshCacheInfo}
            onColdRebuildCache={handleColdRebuildCache}
            updaterStatus={updater.status}
            updaterInfo={updater.updateInfo}
            updaterProgress={updater.progress}
            updaterError={updater.error}
            onCheckForUpdates={() => updater.checkForUpdates({ silent: false })}
            onInstallUpdate={updater.installAndRelaunch}
            fullDiskAccessStatus={fullDiskAccessStatus}
            onOpenFullDiskAccessGuide={reopenPermissionGuide}
          />
        </Suspense>
      ) : null}
      {toastMessage ? (
        <div className="velo-toast" role="status" aria-live="polite">
          {toastMessage}
        </div>
      ) : null}
      {showFullDiskAccessOverlay && (
        <Suspense fallback={null}>
          <LazyPermissionOverlay
            title={t('app.fullDiskAccess.title')}
            description={t('app.fullDiskAccess.description')}
            steps={permissionSteps}
            statusMessage={overlayStatusMessage}
            onRequestPermission={requestFullDiskAccessPermission}
            disabled={isCheckingFullDiskAccess}
            actionLabel={openSettingsLabel}
            appBundlePath={appBundlePath}
            onRevealAppInFinder={handleRevealInFinder}
            onSkipToPersonalMode={skipToPersonalMode}
            onClose={skipToPersonalMode}
          />
        </Suspense>
      )}
    </>
  );
}

export default App;
