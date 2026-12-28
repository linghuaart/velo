import { useRef, useCallback, useEffect, useMemo, useState } from 'react';
import type { ChangeEvent, CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import './App.css';
import './styles/velo.css';
import { FileRow } from './components/FileRow';
import { SearchBar } from './components/SearchBar';
import { FilesTabContent } from './components/FilesTabContent';
import { PermissionOverlay } from './components/PermissionOverlay';
import PreferencesOverlay from './components/PreferencesOverlay';
import StatusBar from './components/StatusBar';
import { VeloFilterBar } from './components/VeloFilterBar';
import { PreviewInspector } from './components/PreviewInspector';
import { CommandPalette } from './components/CommandPalette';
import { QuickHomePanel } from './components/QuickHomePanel';
import type { NodeInfoResponse, SearchResultItem } from './types/search';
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
import {
  formatDirectoryScopeQuery,
  loadSavedSearches,
  saveSavedSearches,
} from './utils/veloQueryFilters';
import {
  buildVeloMcpConfigJson,
  formatAiMarkdownContext,
  formatAiPathsReference,
  type AiContextSnippet,
} from './utils/aiContext';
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
    state,
    searchParams,
    updateSearchParams,
    queueSearch,
    queueDirectorySearch,
    queueDirectoryScopeOpen,
    handleStatusUpdate,
    setLifecycleState,
    requestRescan,
  } = useFileSearch();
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
    searchError,
    lifecycleState,
  } = state;

  const eventsPanelRef = useRef<FSEventsPanelHandle | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const virtualListRef = useRef<VirtualListHandle | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const {
    prefs: searchPrefs,
    setPinyinEnabled,
    setHideOnOpen,
    setClearOnQuickLaunch,
    setPreferredEditor,
    setQuickLaunchShortcut,
    setSmartRankingEnabled,
    setQuickHomeEnabled,
    resetSearchPrefs,
    defaults: defaultSearchPrefs,
  } = useVeloSearchPrefs();

  // Keep backend pinyin matching synced with user preference.
  useEffect(() => {
    const currentEffective = searchParams.pinyinEnabled !== false;
    if (currentEffective !== searchPrefs.pinyinEnabled) {
      updateSearchParams({ pinyinEnabled: searchPrefs.pinyinEnabled });
    }
  }, [searchParams.pinyinEnabled, searchPrefs.pinyinEnabled, updateSearchParams]);

  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() =>
    readStoredString<LayoutMode>(LAYOUT_MODE_KEY, ['workbench', 'compact'], 'workbench'),
  );
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    readStoredString<ViewMode>(VIEW_MODE_KEY, ['list', 'grid'], 'list'),
  );
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() =>
    readStoredBool(INSPECTOR_OPEN_KEY, true),
  );
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>(() => loadSavedSearches());
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [paletteTrashPaths, setPaletteTrashPaths] = useState<string[] | null>(null);
  const [availableEditors, setAvailableEditors] = useState<EditorInfo[]>([]);
  const [quickScopes, setQuickScopes] = useState<QuickScopeInfo[]>([]);
  const [appBundlePath, setAppBundlePath] = useState<string | null>(null);
  const [cacheInfo, setCacheInfo] = useState<CacheInfoPayload | null>(null);
  const [frecencyRecords, setFrecencyRecords] = useState<FrecencyRecord[]>(() =>
    loadFrecencyRecords(),
  );
  const [browseAllInEmptyQuery, setBrowseAllInEmptyQuery] = useState(false);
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

  const recentFiles = useMemo(
    () => [...frecencyRecords].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, 9),
    [frecencyRecords],
  );
  const frecencyScoresRef = useRef<Record<string, number>>({});
  frecencyScoresRef.current = useMemo(
    () => computeFrecencyScoreMap(frecencyRecords),
    [frecencyRecords],
  );

  useEffect(() => {
    writeStoredValue(LAYOUT_MODE_KEY, layoutMode);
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
        if (viewMode === 'grid') {
          setSmartRankSettledVersion(versionSnapshot);
        }
      })
      .catch(() => {
        if (smartRankSeqRef.current !== seq) return;
        // Fallback silently to displayedResults if IPC unavailable (e.g. unit tests).
        if (viewMode === 'grid') {
          setSmartRankSettledVersion(versionSnapshot);
        }
      });

    return () => {
      smartRankSeqRef.current += 1;
    };
  }, [currentQuery, displayedResults, displayedResultsVersion, smartRankEligible, viewMode]);

  const hasFreshSmartRanking =
    smartRankEligible && smartRankedView?.version === displayedResultsVersion;
  const isSmartRankingPending =
    viewMode === 'grid' &&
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

  // In grid mode VirtualList isn't mounted, so resolve selected paths from gridResolvedItems.
  const selectedPaths = useMemo(() => {
    if (viewMode !== 'grid') {
      return listSelectedPaths;
    }
    if (listSelectedPaths.length > 0) {
      return listSelectedPaths;
    }
    return selectedIndices
      .map((index) => gridResolvedItems[index]?.path)
      .filter((p): p is string => Boolean(p));
  }, [gridResolvedItems, listSelectedPaths, selectedIndices, viewMode]);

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

  const getQuickLookPaths = useCallback(
    () => (activeTab === 'files' ? selectedPaths : []),
    [activeTab, selectedPaths],
  );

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

  const handleCopyAiReference = useCallback(
    async (paths: readonly string[]) => {
      const formatted = formatAiPathsReference(paths);
      if (!formatted) return;
      const ok = await handleCopyText(formatted);
      if (ok) {
        showToast(
          paths.length === 1
            ? '已复制 AI @路径引用'
            : `已复制 ${paths.length} 个 AI @路径引用`,
        );
      }
    },
    [handleCopyText, showToast],
  );

  const handleCopyAiCodeContext = useCallback(
    async (paths: readonly string[]) => {
      const cleanPaths = paths.filter(Boolean);
      if (cleanPaths.length === 0) return;
      try {
        const snippets = await invoke<AiContextSnippet[]>('read_files_for_ai_context', {
          paths: cleanPaths,
        });
        if (Array.isArray(snippets) && snippets.length > 0) {
          const ok = await handleCopyText(formatAiMarkdownContext(snippets));
          if (ok) {
            showToast(`已复制 ${snippets.length} 个文件代码上下文给 AI`);
          }
          return;
        }
      } catch (err) {
        console.error('Failed to read files for AI context', err);
      }
      await handleCopyAiReference(cleanPaths);
    },
    [handleCopyAiReference, handleCopyText, showToast],
  );

  const handleCopyMcpConfig = useCallback(async (): Promise<boolean> => {
    const mcpBin = appBundlePath
      ? `${appBundlePath}/Contents/MacOS/velo-mcp`
      : '/Applications/Velo.app/Contents/MacOS/velo-mcp';
    const ok = await handleCopyText(buildVeloMcpConfigJson(mcpBin));
    if (ok) {
      showToast('已复制 velo-mcp 配置 JSON');
    }
    return ok;
  }, [appBundlePath, handleCopyText, showToast]);

  const {
    showContextMenu: showFilesContextMenu,
    showHeaderContextMenu: showFilesHeaderContextMenu,
  } = useContextMenu(
    autoFitColumns,
    toggleQuickLook,
    handleContextMenuTrashRequest,
    handleOpenPath,
    (paths) => {
      void handleCopyAiReference(paths);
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
    (paths) => {
      void handleCopyAiReference(paths);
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

  const openResultByIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= effectiveResults.length) return;
      const cachedPath =
        viewMode === 'grid'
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
    [effectiveResults, handleOpenPath, viewMode],
  );

  const handleQuickLaunch = useCallback(() => {
    if (searchPrefs.clearOnQuickLaunch) {
      if (activeTab === 'events') {
        setEventFilterQuery('');
      } else {
        submitFilesQuery('', { immediate: true });
      }
    }
  }, [activeTab, searchPrefs.clearOnQuickLaunch, setEventFilterQuery, submitFilesQuery]);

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

  const navigateSelection = useStableEvent(moveSelection);
  const triggerQuickLook = useStableEvent(toggleQuickLook);

  useAppHotkeys({
    activeTab,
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

  const showFullDiskAccessOverlay = fullDiskAccessStatus === 'denied' && !skippedForPersonalMode;
  const showPersonalModeBanner = fullDiskAccessStatus === 'denied' && skippedForPersonalMode;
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

  // Velo workspace global shortcuts, overlay isolation (P2-3), Cmd+1..9 quick open, and grid keyboard nav (P1-7).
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
          (key === 'a' && event.shiftKey && !isEditableElement(event.target)) ||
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

      if (isVeloGlobalShortcut) {
        if (isQuickOpenDigit) {
          if (activeTab !== 'files') return;
          const idx = Number(event.key) - 1;
          if (showQuickHome) {
            const target = recentFiles[idx];
            if (!target) return;
            event.preventDefault();
            event.stopPropagation();
            handleOpenPath(target.path);
            return;
          }
          if (displayState !== 'results' || idx >= effectiveResults.length) return;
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
          setLayoutMode((prev) => (prev === 'workbench' ? 'compact' : 'workbench'));
        } else if (key === 'a' && event.shiftKey) {
          if (activeTab === 'files' && !showQuickHome && selectedPaths.length > 0) {
            void handleCopyAiReference(selectedPaths);
          }
        } else if (isTabSwitch) {
          const isFirst = event.code === 'Digit1' || event.key === '1' || event.key === '!';
          onTabChange(isFirst ? 'files' : 'events');
        }
        return;
      }

      // Grid-mode keyboard navigation (P1-7) — works independently of unmounted VirtualList.
      if (
        activeTab === 'files' &&
        !showQuickHome &&
        displayState === 'results' &&
        viewMode === 'grid' &&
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

        if (event.key === 'Enter' && !event.shiftKey) {
          if (selectedPaths.length > 0) {
            event.preventDefault();
            event.stopPropagation();
            selectedPaths.forEach((p) => handleOpenPath(p));
          }
          return;
        }

        if (
          event.key === 'ArrowLeft' ||
          event.key === 'ArrowRight' ||
          event.key === 'ArrowUp' ||
          event.key === 'ArrowDown'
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
    focusSearchInput,
    handleCopyAiReference,
    handleOpenPath,
    handleRowSelect,
    isPreferencesOpen,
    onTabChange,
    openResultByIndex,
    recentFiles,
    selectedPaths,
    showFullDiskAccessOverlay,
    showQuickHome,
    triggerQuickLook,
    viewMode,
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
      submitFilesQuery(nextQuery, { immediate: true });
      if (options !== undefined) {
        const nextDir = options.directoryQuery?.trim() ?? '';
        queueDirectoryScopeOpen(nextDir.length > 0);
        queueDirectorySearch(nextDir, { immediate: true });
      }
    },
    [activeTab, onTabChange, queueDirectoryScopeOpen, queueDirectorySearch, submitFilesQuery],
  );

  const handleScopeDirectory = useCallback(
    (directoryPath: string) => {
      if (activeTab !== 'files') {
        onTabChange('files');
      }
      const formatted = formatDirectoryScopeQuery(directoryPath);
      queueDirectoryScopeOpen(formatted.length > 0);
      queueDirectorySearch(formatted, { immediate: true });
      focusSearchInput();
    },
    [activeTab, focusSearchInput, onTabChange, queueDirectoryScopeOpen, queueDirectorySearch],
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
    activeTab === 'files' ? t('search.placeholder.files') : t('search.placeholder.events');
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
    layoutMode === 'compact' ? ' container--compact' : ''
  }`;
  const showInspector =
    activeTab === 'files' && !showQuickHome && layoutMode === 'workbench' && inspectorOpen;
  const activePreviewPath = selectedPaths.length > 0 ? selectedPaths[0] : null;

  return (
    <>
      <main
        className={mainContainerClassName}
        aria-hidden={showFullDiskAccessOverlay || isPreferencesOpen}
      >
        <div className="velo-header-stack">
          <div className="velo-titlebar" data-tauri-drag-region="">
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
            />
          </div>
          {activeTab === 'files' ? (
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
                setLayoutMode((prev) => (prev === 'workbench' ? 'compact' : 'workbench'))
              }
              onOpenCommandPalette={openCommandPalette}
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
          {showPersonalModeBanner ? (
            <div className="velo-fda-banner" role="status">
              <span className="velo-fda-banner__text">
                <span className="velo-fda-banner__dot" aria-hidden="true" />
                <span>
                  当前处于个人目录模式（桌面 / 文稿 / 下载等），授权后可解锁全盘与微信文件检索
                </span>
              </span>
              {reopenPermissionGuide ? (
                <button
                  type="button"
                  className="velo-fda-banner__action"
                  onClick={reopenPermissionGuide}
                >
                  去开启全盘权限
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="velo-workbench-body">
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
                  quickScopes={quickScopes}
                  savedSearches={savedSearches}
                  scannedFiles={scannedFiles}
                  onOpenFile={handleOpenPath}
                  onRevealInFinder={handleRevealInFinder}
                  onScopeDirectory={handleScopeDirectory}
                  onApplyPreset={(q, dir) => handleApplyQueryFromBar(q, { directoryQuery: dir })}
                  onBrowseAllFiles={() => setBrowseAllInEmptyQuery(true)}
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
                  rowHeight={ROW_HEIGHT}
                  overscan={OVERSCAN_ROW_COUNT}
                  renderRow={renderRow}
                  onScrollSync={handleHorizontalSync}
                  sortState={sortState}
                  onSortToggle={handleSortToggle}
                  sortDisabled={sortButtonsDisabled}
                  sortDisabledTooltip={sortDisabledTooltip}
                  viewMode={viewMode}
                  selectedIndices={selectedIndexSet}
                  activeIndex={activeRowIndex}
                  selectedPathsForDrag={selectedPaths}
                  onGridSelect={handleRowSelect}
                  onGridOpen={handleOpenPath}
                  onGridContextMenu={handleRowContextMenu}
                  onGridItemsResolved={setGridResolvedItems}
                  deferGridFetch={isSmartRankingPending}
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
            />
          ) : null}
        </div>

        <StatusBar
          scannedFiles={scannedFiles}
          processedEvents={processedEvents}
          lifecycleState={lifecycleState}
          searchDurationMs={durationMs}
          resultCount={resultCount}
          activeTab={activeTab}
          onTabChange={onTabChange}
          onRequestRescan={requestRescan}
          rescanErrorCount={rescanErrors}
        />
      </main>

      <CommandPalette
        open={commandPaletteOpen}
        onClose={closeCommandPalette}
        selectedPaths={selectedPaths}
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
        onCopyAiReference={handleCopyAiReference}
        onCopyAiCodeContext={handleCopyAiCodeContext}
        onTrashFiles={handleTrashFiles}
        onTrashed={handleTrashed}
        onToggleLayoutMode={() =>
          setLayoutMode((prev) => (prev === 'workbench' ? 'compact' : 'workbench'))
        }
        onToggleViewMode={() => setViewMode((prev) => (prev === 'list' ? 'grid' : 'list'))}
        onToggleInspector={() => setInspectorOpen((prev) => !prev)}
        onSetTheme={handleSetTheme}
        onApplyPreset={(q, dir) => handleApplyQueryFromBar(q, { directoryQuery: dir })}
        onSaveCurrentSearch={handleSaveSearch}
        onRequestRescan={requestRescan}
        onOpenPreferences={openPreferences}
      />

      <PreferencesOverlay
        open={isPreferencesOpen}
        onClose={closePreferences}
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
        onCopyMcpConfig={handleCopyMcpConfig}
      />
      {toastMessage ? (
        <div className="velo-toast" role="status" aria-live="polite">
          {toastMessage}
        </div>
      ) : null}
      {showFullDiskAccessOverlay && (
        <PermissionOverlay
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
      )}
    </>
  );
}

export default App;
