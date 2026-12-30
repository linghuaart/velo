import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AI_COLOR_PRESETS,
  AI_DEFAULT_COLOR_TOLERANCE,
  AI_DEFAULT_SEARCH_LIMIT,
  AI_MODALITY_LABELS,
  AI_MODEL_SIZES,
  createEmptyAiSearchRequest,
  type AiConfig,
  type AiIndexProgress,
  type AiModuleStatus,
  type AiSearchHit,
  type AiSearchRequest,
  type AiSearchResponse,
  type FileModality,
  type MatchSource,
} from '../types/ai';
import type {
  AiBrowseRequest,
  AiBrowseResponse,
  AiBrowseSort,
  AiClusterRequest,
  AiClustersResponse,
  AiLibraryInsights,
  AiVisualMapRequest,
  AiVisualMapResponse,
  AiVisualViewMode,
} from '../types/aiVisual';
import { useAiSingleThumbnail, useAiThumbnails } from '../hooks/useAiThumbnails';
import { AiLibraryOverview } from './AiLibraryOverview';
import { AiResultInspector } from './AiResultInspector';
import { AiClustersView, AiVisualMapView } from './AiVisualViews';
import { AiCompareModal } from './AiCompareModal';
import { renderHighlightedText, sanitizeDisplayExcerpt } from '../utils/aiHighlight';
import './AiModule.css';

export const AI_RECENT_QUERIES_STORAGE_KEY = 'velo.ai.recent_queries';
const MAX_RECENT_QUERIES = 8;
const DEFAULT_CLUSTER_THRESHOLD = 0.82;
const DEFAULT_BROWSE_LIMIT = 60;

export type AiWorkbenchShellProps = {
  config: AiConfig;
  status: AiModuleStatus | null;
  searchResponse: AiSearchResponse | null;
  browseResponse?: AiBrowseResponse | null;
  insights?: AiLibraryInsights | null;
  clustersResponse?: AiClustersResponse | null;
  visualMapResponse?: AiVisualMapResponse | null;
  indexProgress?: AiIndexProgress | null;
  isSearching: boolean;
  isBrowsing?: boolean;
  isLoadingClusters?: boolean;
  isLoadingMap?: boolean;
  isLoadingInsights?: boolean;
  isRetryingFailed?: boolean;
  error?: string | null;
  onClearError?: () => void;
  onSearch: (request: AiSearchRequest) => Promise<void> | void;
  onBrowseAssets?: (request: AiBrowseRequest) => Promise<void> | void;
  onRefreshInsights?: () => Promise<void> | void;
  onLoadClusters?: (request: AiClusterRequest) => Promise<void> | void;
  onLoadVisualMap?: (request: AiVisualMapRequest) => Promise<void> | void;
  onRetryFailed?: () => Promise<void> | void;
  onFindSimilar: (
    path: string,
    options?: { colorHex?: string | null; limit?: number },
  ) => Promise<void> | void;
  onSearchByImageFile: (
    file: File,
    options?: {
      colorHex?: string | null;
      colorTolerance?: number | null;
      modalities?: FileModality[];
      limit?: number;
    },
  ) => Promise<void> | void;
  onSearchClipboardImage: (options?: {
    limit?: number;
    colorHex?: string | null;
  }) => Promise<void> | void;
  onOpenHit: (hit: AiSearchHit) => Promise<void> | void;
  onQuickLook?: (hit: AiSearchHit) => Promise<void> | void;
  onCopyImage?: (hit: AiSearchHit) => Promise<void> | void;
  onRevealInFinder?: (hit: AiSearchHit) => Promise<void> | void;
  onSaveAnnotation?: (
    path: string,
    payload: { tags: string[]; note: string | null; starred: boolean },
  ) => Promise<boolean | void> | boolean | void;
  onBatchAddTag?: (paths: string[], tag: string) => Promise<number | void> | void;
  onOpenAiSettings?: () => void;
  onStartIndex?: (options?: { folders?: string[]; forceReindex?: boolean }) => Promise<void> | void;
  onPauseIndex?: () => Promise<void> | void;
  onResumeIndex?: () => Promise<void> | void;
  initialQuery?: string;
  initialSimilarPath?: string | null;
  initialViewMode?: AiVisualViewMode;
  className?: string;
};

const MODALITY_FILTER_ITEMS: readonly { id: FileModality | 'all'; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'image', label: '图片' },
  { id: 'pdf', label: 'PDF' },
  { id: 'document', label: '文档' },
  { id: 'audio', label: '音视频' },
  { id: 'code', label: '代码' },
  { id: 'web_clip', label: '网页剪藏' },
];

const QUICK_EXAMPLES: readonly string[] = [
  '蓝绿渐变蝴蝶珐琅耳钉',
  '中式发簪头饰',
  '上周合同报价单',
  '播客讲睡眠的片段',
];

const VIEW_MODES: readonly { id: AiVisualViewMode; label: string }[] = [
  { id: 'grid', label: '网格画廊' },
  { id: 'list', label: '详情列表' },
  { id: 'clusters', label: '相似款聚类' },
  { id: 'map', label: '语义星图 (2D)' },
];

function readRecentQueries(): string[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(AI_RECENT_QUERIES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_RECENT_QUERIES);
  } catch {
    return [];
  }
}

function saveRecentQueries(items: readonly string[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      AI_RECENT_QUERIES_STORAGE_KEY,
      JSON.stringify(items.slice(0, MAX_RECENT_QUERIES)),
    );
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function parentFolderName(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return '';
  const parent = normalized.slice(0, idx);
  return basenameOf(parent);
}

function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatLocationBadge(hit: AiSearchHit): string | null {
  if (hit.loc == null || !Number.isFinite(hit.loc)) return null;
  if (hit.modality === 'pdf') return `第 ${Math.max(1, Math.round(hit.loc))} 页`;
  if (hit.modality === 'audio' || hit.modality === 'video') return formatTimestamp(hit.loc);
  if (hit.modality === 'code') return `L${Math.max(1, Math.round(hit.loc))}`;
  return null;
}

function formatMatchSource(source: MatchSource, modality: FileModality): string {
  switch (source) {
    case 'semantic':
      return modality === 'image' ? '画面语义' : '语义匹配';
    case 'visual_similar':
      return '以图搜图';
    case 'ocr':
      return 'OCR 文字';
    case 'color':
      return '主色匹配';
    case 'keyword':
      return '关键词';
  }
}

function computeConfidencePct(hit: AiSearchHit): number | null {
  if (hit.cosine != null && Number.isFinite(hit.cosine)) {
    return Math.round(Math.min(1, Math.max(0, hit.cosine)) * 100);
  }
  if (Number.isFinite(hit.score) && hit.score > 0 && hit.score <= 1) {
    return Math.round(hit.score * 100);
  }
  return null;
}

type MatchTierInfo = {
  label: string;
  className: string;
  title: string;
};

function computeMatchTier(hit: AiSearchHit): MatchTierInfo | null {
  const confidence = computeConfidencePct(hit);
  const titleParts: string[] = [];
  if (hit.cosine != null && Number.isFinite(hit.cosine)) {
    titleParts.push(`余弦相似度 ${Math.round(Math.min(1, Math.max(0, hit.cosine)) * 100)}%`);
  } else if (confidence != null) {
    titleParts.push(`相关度 ${confidence}%`);
  }
  if (hit.z_score != null && Number.isFinite(hit.z_score)) {
    titleParts.push(`z=${hit.z_score >= 0 ? `+${hit.z_score.toFixed(2)}` : hit.z_score.toFixed(2)}σ`);
  }
  const title = titleParts.join(' · ') || '语义匹配';

  if (hit.z_score != null && Number.isFinite(hit.z_score)) {
    if (hit.z_score >= 2.0) {
      return {
        label: '高度匹配',
        className: 'velo-ai-tier-badge velo-ai-tier-badge--high',
        title,
      };
    }
    if (hit.z_score >= 1.35) {
      return {
        label: '强相关',
        className: 'velo-ai-tier-badge velo-ai-tier-badge--strong',
        title,
      };
    }
  }
  if (confidence != null) {
    return {
      label: `${confidence}%`,
      className: `velo-ai-tier-badge${confidence >= 82 ? ' velo-ai-tier-badge--high' : ''}`,
      title,
    };
  }
  return null;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    target.isContentEditable
  );
}

function ModalityGlyph({ modality }: { modality: FileModality }): React.JSX.Element {
  switch (modality) {
    case 'image':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="9" cy="9.5" r="1.8" />
          <path d="M21 16l-5-5-6 6-2-2-5 5" />
        </svg>
      );
    case 'pdf':
    case 'document':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 3h8l4 4v14H6z" />
          <path d="M14 3v4h4M9 12h6M9 16h6" />
        </svg>
      );
    case 'audio':
    case 'video':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <polygon points="10,9 16,12 10,15" />
        </svg>
      );
    case 'code':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
        </svg>
      );
  }
}

function ViewModeIcon({ mode }: { mode: AiVisualViewMode }): React.JSX.Element {
  switch (mode) {
    case 'grid':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2" y="2" width="5" height="5" rx="1" />
          <rect x="9" y="2" width="5" height="5" rx="1" />
          <rect x="2" y="9" width="5" height="5" rx="1" />
          <rect x="9" y="9" width="5" height="5" rx="1" />
        </svg>
      );
    case 'list':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
        </svg>
      );
    case 'clusters':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="5" cy="5.5" r="2.2" />
          <circle cx="11" cy="5" r="2" />
          <circle cx="8" cy="11.2" r="2.3" />
        </svg>
      );
    case 'map':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="4" cy="11.5" r="1.5" />
          <circle cx="8.5" cy="4.5" r="1.5" />
          <circle cx="12.5" cy="9.5" r="1.5" />
          <path d="M5 10.2l2.6-4.5M9.8 5.6l1.8 2.8" />
        </svg>
      );
  }
}

export function AiWorkbenchShell({
  config,
  status,
  searchResponse,
  browseResponse = null,
  insights = null,
  clustersResponse = null,
  visualMapResponse = null,
  indexProgress = null,
  isSearching,
  isBrowsing = false,
  isLoadingClusters = false,
  isLoadingMap = false,
  isLoadingInsights = false,
  isRetryingFailed = false,
  error = null,
  onClearError,
  onSearch,
  onBrowseAssets,
  onRefreshInsights,
  onLoadClusters,
  onLoadVisualMap,
  onRetryFailed,
  onFindSimilar,
  onSearchByImageFile,
  onSearchClipboardImage,
  onOpenHit,
  onQuickLook,
  onCopyImage,
  onRevealInFinder,
  onSaveAnnotation,
  onBatchAddTag,
  onOpenAiSettings,
  onStartIndex,
  onPauseIndex,
  onResumeIndex,
  initialQuery = '',
  initialSimilarPath = null,
  initialViewMode = 'grid',
  className = '',
}: AiWorkbenchShellProps): React.JSX.Element {
  const [query, setQuery] = useState<string>(initialQuery);
  const [recentQueries, setRecentQueries] = useState<string[]>(() => readRecentQueries());
  const [selectedModalities, setSelectedModalities] = useState<FileModality[]>([]);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [selectedColor, setSelectedColor] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [starredOnly, setStarredOnly] = useState<boolean>(false);
  const [colorTolerance, setColorTolerance] = useState<number>(AI_DEFAULT_COLOR_TOLERANCE);
  const [sort, setSort] = useState<AiBrowseSort>('recent');
  const [browseOffset, setBrowseOffset] = useState<number>(0);
  const [viewMode, setViewMode] = useState<AiVisualViewMode>(initialViewMode);
  const [clusterThreshold, setClusterThreshold] = useState<number>(DEFAULT_CLUSTER_THRESHOLD);
  const [mapFocusPath, setMapFocusPath] = useState<string | null>(null);
  const [selectedHit, setSelectedHit] = useState<AiSearchHit | null>(null);
  const [showWeakHits, setShowWeakHits] = useState<boolean>(false);
  const [multiSelectedPaths, setMultiSelectedPaths] = useState<string[]>([]);
  const [batchTagInput, setBatchTagInput] = useState<string>('');
  const [batchNotice, setBatchNotice] = useState<string | null>(null);
  const [compareOpen, setCompareOpen] = useState<boolean>(false);
  const [dropZoneOpen, setDropZoneOpen] = useState<boolean>(false);
  const [isDraggingImage, setIsDraggingImage] = useState<boolean>(false);
  const [isGlobalDragging, setIsGlobalDragging] = useState<boolean>(false);
  const [activeSimilarPath, setActiveSimilarPath] = useState<string | null>(initialSimilarPath);
  const [activeRefFile, setActiveRefFile] = useState<{
    file: File;
    previewUrl: string | null;
  } | null>(null);
  const [hasExplicitSearch, setHasExplicitSearch] = useState<boolean>(
    Boolean(initialQuery.trim() || initialSimilarPath),
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef<number>(0);

  const notEnabled = !config.enabled;
  const modelMissing = config.enabled && status !== null && !status.text_model_ready;
  const indexedFilesCount = status?.stats.indexed_files ?? insights?.indexed_files ?? 0;
  const noIndexedFolders =
    config.enabled &&
    !modelMissing &&
    config.indexed_folders.length === 0 &&
    indexedFilesCount === 0;
  const foldersButEmptyIndex =
    config.enabled &&
    !modelMissing &&
    status !== null &&
    config.indexed_folders.length > 0 &&
    indexedFilesCount === 0 &&
    !status.is_indexing &&
    !indexProgress?.is_indexing;
  const isReadyToExplore =
    !notEnabled && !modelMissing && !noIndexedFolders && !foldersButEmptyIndex;

  const isSearchMode = Boolean(
    hasExplicitSearch ||
      query.trim().length > 0 ||
      activeSimilarPath ||
      activeRefFile,
  );

  const pushRecentQuery = useCallback((raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    setRecentQueries((prev) => {
      const next = [trimmed, ...prev.filter((item) => item !== trimmed)].slice(
        0,
        MAX_RECENT_QUERIES,
      );
      saveRecentQueries(next);
      return next;
    });
  }, []);

  const buildSearchRequest = useCallback(
    (overrides: Partial<AiSearchRequest> = {}): AiSearchRequest => {
      const nextColor = overrides.color_hex !== undefined ? overrides.color_hex : selectedColor;
      const nextModalities =
        overrides.modalities !== undefined ? overrides.modalities : selectedModalities;
      const nextQuery = overrides.query !== undefined ? overrides.query : query;
      const nextFolders =
        overrides.folders !== undefined
          ? overrides.folders
          : selectedFolder
            ? [selectedFolder]
            : [];
      const nextTag = overrides.tag !== undefined ? overrides.tag : selectedTag;
      const nextStarred =
        overrides.starred_only !== undefined ? overrides.starred_only : starredOnly;
      return createEmptyAiSearchRequest({
        query: nextQuery.trim(),
        modalities: nextModalities,
        folders: nextFolders,
        color_hex: nextColor,
        color_tolerance: nextColor ? colorTolerance : null,
        similar_to_path:
          overrides.similar_to_path !== undefined ? overrides.similar_to_path : activeSimilarPath,
        code_only: nextModalities.length === 1 && nextModalities[0] === 'code',
        tag: nextTag,
        starred_only: nextStarred,
        mrl_dim: config.mrl_dim,
        limit: AI_DEFAULT_SEARCH_LIMIT,
        ...overrides,
      });
    },
    [
      activeSimilarPath,
      colorTolerance,
      config.mrl_dim,
      query,
      selectedColor,
      selectedFolder,
      selectedModalities,
      selectedTag,
      starredOnly,
    ],
  );

  const triggerSearch = useCallback(
    (overrides: Partial<AiSearchRequest> = {}, recordHistory = false) => {
      const req = buildSearchRequest(overrides);
      if (
        !req.query &&
        !req.color_hex &&
        !req.similar_to_path &&
        !req.query_image_base64 &&
        !req.tag &&
        !req.starred_only
      ) {
        return;
      }
      if (recordHistory && req.query) {
        pushRecentQuery(req.query);
      }
      setShowWeakHits(false);
      setHasExplicitSearch(true);
      void onSearch(req);
    },
    [buildSearchRequest, onSearch, pushRecentQuery],
  );

  // Real thumbnail for active similar-to reference path
  const activeSimilarThumb = useAiSingleThumbnail(activeSimilarPath, 160);

  // Auto-load library insights when ready
  useEffect(() => {
    if (!isReadyToExplore || !onRefreshInsights) return;
    void onRefreshInsights();
  }, [isReadyToExplore, onRefreshInsights]);

  // Zero-query auto-browse on mount and whenever browse filters change
  useEffect(() => {
    if (!isReadyToExplore || !onBrowseAssets || isSearchMode) return;
    if (viewMode !== 'grid' && viewMode !== 'list') return;
    void onBrowseAssets({
      modalities: selectedModalities,
      folders: selectedFolder ? [selectedFolder] : [],
      color_hex: selectedColor,
      color_tolerance: selectedColor ? colorTolerance : null,
      tag: selectedTag,
      starred_only: starredOnly,
      sort,
      offset: browseOffset,
      limit: DEFAULT_BROWSE_LIMIT,
    });
  }, [
    browseOffset,
    colorTolerance,
    isReadyToExplore,
    isSearchMode,
    onBrowseAssets,
    selectedColor,
    selectedFolder,
    selectedModalities,
    selectedTag,
    sort,
    starredOnly,
    viewMode,
  ]);

  // Load clusters automatically when switching to clusters mode or adjusting threshold/filters
  useEffect(() => {
    if (!isReadyToExplore || viewMode !== 'clusters' || !onLoadClusters) return;
    void onLoadClusters({
      threshold: clusterThreshold,
      min_size: 2,
      max_clusters: 40,
      modalities: selectedModalities,
      folders: selectedFolder ? [selectedFolder] : [],
    });
  }, [
    clusterThreshold,
    isReadyToExplore,
    onLoadClusters,
    selectedFolder,
    selectedModalities,
    viewMode,
  ]);

  // Load 2D semantic map automatically when switching to map mode or changing focus/filters
  useEffect(() => {
    if (!isReadyToExplore || viewMode !== 'map' || !onLoadVisualMap) return;
    void onLoadVisualMap({
      modalities: selectedModalities,
      folders: selectedFolder ? [selectedFolder] : [],
      limit: 600,
      focus_path: mapFocusPath,
      neighbor_k: 8,
    });
  }, [
    isReadyToExplore,
    mapFocusPath,
    onLoadVisualMap,
    selectedFolder,
    selectedModalities,
    viewMode,
  ]);

  // React to external initialSimilarPath handoff (e.g. from PreviewInspector)
  useEffect(() => {
    if (initialSimilarPath) {
      setActiveSimilarPath(initialSimilarPath);
      setDropZoneOpen(true);
      setHasExplicitSearch(true);
      void onFindSimilar(initialSimilarPath, {
        colorHex: selectedColor,
        limit: AI_DEFAULT_SEARCH_LIMIT,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSimilarPath]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const prevUrl = activeRefFile?.previewUrl;
    return () => {
      if (prevUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(prevUrl);
      }
    };
  }, [activeRefFile]);

  const handleRunImageFile = useCallback(
    (file: File) => {
      if (!file.type.startsWith('image/')) return;
      let previewUrl: string | null = null;
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        previewUrl = URL.createObjectURL(file);
      }
      setActiveSimilarPath(null);
      setActiveRefFile({ file, previewUrl });
      setDropZoneOpen(true);
      setHasExplicitSearch(true);
      if (viewMode === 'clusters' || viewMode === 'map') {
        setViewMode('grid');
      }
      void onSearchByImageFile(file, {
        colorHex: selectedColor,
        colorTolerance: selectedColor ? colorTolerance : null,
        modalities: selectedModalities.length > 0 ? selectedModalities : ['image'],
        limit: AI_DEFAULT_SEARCH_LIMIT,
      });
    },
    [colorTolerance, onSearchByImageFile, selectedColor, selectedModalities, viewMode],
  );

  // Instant ⌘V paste-image detection while workbench is active
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            handleRunImageFile(file);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [handleRunImageFile]);

  const displayedHits: AiSearchHit[] = useMemo(() => {
    if (isSearchMode) return searchResponse?.hits ?? [];
    return browseResponse?.hits ?? [];
  }, [browseResponse?.hits, isSearchMode, searchResponse?.hits]);

  // Keep selectedHit hydrated across all 4 visual views (grid/list, clusters, 2D map)
  // whenever annotations (tags/note/starred) update in-place.
  const activeInspectorHit = useMemo(() => {
    if (!selectedHit) return null;
    const fromDisplayed = displayedHits.find((h) => h.path === selectedHit.path);
    if (fromDisplayed) return fromDisplayed;
    if (clustersResponse?.clusters) {
      for (const cluster of clustersResponse.clusters) {
        const match = cluster.members.find((m) => m.path === selectedHit.path);
        if (match) return match;
      }
    }
    if (visualMapResponse?.points) {
      const point = visualMapResponse.points.find((p) => p.path === selectedHit.path);
      if (point) {
        return {
          ...selectedHit,
          tags: point.tags ?? selectedHit.tags ?? [],
          note: point.note !== undefined ? point.note : selectedHit.note ?? null,
          starred: point.starred !== undefined ? Boolean(point.starred) : Boolean(selectedHit.starred),
        };
      }
    }
    return selectedHit;
  }, [clustersResponse?.clusters, displayedHits, selectedHit, visualMapResponse?.points]);

  const handleSaveInspectorAnnotation = useCallback(
    async (
      path: string,
      payload: { tags: string[]; note: string | null; starred: boolean },
    ): Promise<boolean | void> => {
      if (!onSaveAnnotation) return false;
      const res = await onSaveAnnotation(path, payload);
      if (res !== false) {
        setSelectedHit((prev) =>
          prev && prev.path === path
            ? { ...prev, tags: payload.tags, note: payload.note, starred: payload.starred }
            : prev,
        );
      }
      return res;
    },
    [onSaveAnnotation],
  );

  const highlightTerms = useMemo(() => {
    if (!isSearchMode) return undefined;
    const serverTerms = searchResponse?.matched_terms;
    if (serverTerms && serverTerms.length > 0) return serverTerms;
    const raw = query.trim();
    return raw ? raw.split(/\s+/).filter(Boolean) : undefined;
  }, [isSearchMode, query, searchResponse?.matched_terms]);

  // Honest weak-match fold in search mode (only folds when strong_count is explicitly reported).
  const { visibleHits, weakTailCount, hasOnlyWeakMatches } = useMemo(() => {
    if (!isSearchMode || !searchResponse || typeof searchResponse.strong_count !== 'number') {
      return { visibleHits: displayedHits, weakTailCount: 0, hasOnlyWeakMatches: false };
    }
    const sc = Math.max(0, Math.min(searchResponse.strong_count, displayedHits.length));
    const tail = displayedHits.length - sc;
    if (sc > 0 && tail > 0 && !showWeakHits) {
      return {
        visibleHits: displayedHits.slice(0, sc),
        weakTailCount: tail,
        hasOnlyWeakMatches: false,
      };
    }
    return {
      visibleHits: displayedHits,
      weakTailCount: sc > 0 ? tail : 0,
      hasOnlyWeakMatches: sc === 0 && displayedHits.length > 0,
    };
  }, [displayedHits, isSearchMode, searchResponse, showWeakHits]);

  const multiSelectedSet = useMemo(() => new Set(multiSelectedPaths), [multiSelectedPaths]);

  const multiSelectedHits = useMemo(() => {
    if (multiSelectedPaths.length === 0) return [];
    const byPath = new Map<string, AiSearchHit>();
    if (browseResponse?.hits) {
      for (const h of browseResponse.hits) byPath.set(h.path, h);
    }
    if (searchResponse?.hits) {
      for (const h of searchResponse.hits) byPath.set(h.path, h);
    }
    for (const h of displayedHits) byPath.set(h.path, h);
    if (clustersResponse?.clusters) {
      for (const cluster of clustersResponse.clusters) {
        for (const member of cluster.members) {
          if (viewMode === 'clusters' || !byPath.has(member.path)) {
            byPath.set(member.path, member);
          }
        }
      }
    }
    return multiSelectedPaths
      .map((p) => byPath.get(p))
      .filter((h): h is AiSearchHit => Boolean(h));
  }, [
    browseResponse?.hits,
    clustersResponse?.clusters,
    displayedHits,
    multiSelectedPaths,
    searchResponse?.hits,
    viewMode,
  ]);

  const modalityCountsByFilter = useMemo(() => {
    const counts = insights?.modality_counts ?? [];
    const byModality = new Map<FileModality, number>();
    let sum = 0;
    for (const item of counts) {
      if (item.count > 0) {
        byModality.set(item.modality, (byModality.get(item.modality) ?? 0) + item.count);
        sum += item.count;
      }
    }
    return {
      all: sum || (insights?.indexed_files ?? status?.stats.indexed_files ?? 0),
      byModality,
      hasData: counts.length > 0,
    };
  }, [insights?.indexed_files, insights?.modality_counts, status?.stats.indexed_files]);

  const getModalityFilterCount = (id: FileModality | 'all'): number | null => {
    if (!modalityCountsByFilter.hasData && id !== 'all') return null;
    if (id === 'all') {
      return modalityCountsByFilter.all > 0 ? modalityCountsByFilter.all : null;
    }
    if (id === 'audio') {
      const total =
        (modalityCountsByFilter.byModality.get('audio') ?? 0) +
        (modalityCountsByFilter.byModality.get('video') ?? 0);
      return total > 0 ? total : null;
    }
    const count = modalityCountsByFilter.byModality.get(id) ?? 0;
    return count > 0 ? count : null;
  };

  const isCompareModalOpen = compareOpen && multiSelectedHits.length >= 2;

  const toggleMultiSelect = useCallback((path: string) => {
    setMultiSelectedPaths((prev) =>
      prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path],
    );
  }, []);

  const handleBatchAddTagSubmit = useCallback(async () => {
    const clean = batchTagInput.trim().replace(/^#+/, '').trim();
    if (!clean || multiSelectedPaths.length === 0 || !onBatchAddTag) return;
    await onBatchAddTag(multiSelectedPaths, clean);
    setBatchTagInput('');
    setBatchNotice(`已为 ${multiSelectedPaths.length} 项添加标签 #${clean}`);
    window.setTimeout(() => setBatchNotice(null), 2200);
  }, [batchTagInput, multiSelectedPaths, onBatchAddTag]);

  const handleCopyBatchPaths = useCallback(async () => {
    if (multiSelectedPaths.length === 0) return;
    try {
      await navigator.clipboard.writeText(multiSelectedPaths.join('\n'));
      setBatchNotice(`已复制 ${multiSelectedPaths.length} 条路径`);
      window.setTimeout(() => setBatchNotice(null), 1800);
    } catch {
      // Ignore clipboard unavailability.
    }
  }, [multiSelectedPaths]);

  const displayedPaths = useMemo(
    () => visibleHits.map((h) => h.path),
    [visibleHits],
  );

  // Batch native thumbnails (no convertFileSrc!)
  const thumbnails = useAiThumbnails(displayedPaths, 280);

  // Keyboard productivity: ↑/↓/←/→ navigate visible hits, Enter open, Space Quick Look, Esc close inspector
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Compare Modal owns keyboard focus & Escape while open.
      if (isCompareModalOpen) return;

      if (e.key === 'Escape') {
        if (isEditableElement(e.target)) {
          // Blur triggers onBlur auto-save (e.g. note textarea) before a second Esc closes Inspector.
          (e.target as HTMLElement).blur();
          return;
        }
        if (selectedHit) {
          e.preventDefault();
          setSelectedHit(null);
          return;
        }
        if (isGlobalDragging || isDraggingImage) {
          setIsGlobalDragging(false);
          setIsDraggingImage(false);
        }
        return;
      }

      if (isEditableElement(e.target)) return;
      if (viewMode !== 'grid' && viewMode !== 'list') return;
      if (visibleHits.length === 0) return;

      if (e.key === ' ' && activeInspectorHit) {
        e.preventDefault();
        if (onQuickLook) {
          void onQuickLook(activeInspectorHit);
        } else {
          void onOpenHit(activeInspectorHit);
        }
        return;
      }

      if (e.key === 'Enter' && activeInspectorHit && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        void onOpenHit(activeInspectorHit);
        return;
      }

      const delta =
        e.key === 'ArrowRight' || e.key === 'ArrowDown'
          ? 1
          : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
            ? -1
            : 0;
      if (delta === 0) return;

      e.preventDefault();
      const currentIdx = activeInspectorHit
        ? visibleHits.findIndex((h) => h.path === activeInspectorHit.path)
        : -1;
      const nextIdx =
        currentIdx < 0
          ? 0
          : (currentIdx + delta + visibleHits.length) % visibleHits.length;
      setSelectedHit(visibleHits[nextIdx] ?? null);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeInspectorHit,
    isCompareModalOpen,
    isDraggingImage,
    isGlobalDragging,
    onOpenHit,
    onQuickLook,
    selectedHit,
    viewMode,
    visibleHits,
  ]);

  const handleQueryChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const next = e.target.value;
    setQuery(next);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    if (next.trim().length === 0) {
      if (!activeSimilarPath && !activeRefFile) {
        setHasExplicitSearch(false);
        setBrowseOffset(0);
      }
      return;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      triggerSearch({ query: next }, false);
    }, 320);
  };

  const handleQueryKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      triggerSearch({ query }, true);
    }
  };

  const handleClearQuery = (): void => {
    setQuery('');
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    if (!activeSimilarPath && !activeRefFile) {
      setHasExplicitSearch(false);
      setBrowseOffset(0);
    }
  };

  const handleToggleModalityPill = (id: FileModality | 'all'): void => {
    let next: FileModality[];
    if (id === 'all') {
      next = [];
    } else if (id === 'audio') {
      const hasMedia =
        selectedModalities.includes('audio') || selectedModalities.includes('video');
      next = hasMedia
        ? selectedModalities.filter((m) => m !== 'audio' && m !== 'video')
        : [...selectedModalities, 'audio', 'video'];
    } else {
      next = selectedModalities.includes(id)
        ? selectedModalities.filter((m) => m !== id)
        : [...selectedModalities, id];
    }
    setSelectedModalities(next);
    setBrowseOffset(0);
    if (isSearchMode) {
      triggerSearch({ modalities: next });
    }
  };

  const handleOverviewToggleModality = (modality: FileModality): void => {
    const next = selectedModalities.includes(modality)
      ? selectedModalities.filter((m) => m !== modality)
      : [...selectedModalities, modality];
    setSelectedModalities(next);
    setBrowseOffset(0);
    if (isSearchMode) {
      triggerSearch({ modalities: next });
    }
  };

  const isModalityPillActive = (id: FileModality | 'all'): boolean => {
    if (id === 'all') return selectedModalities.length === 0;
    if (id === 'audio') {
      return selectedModalities.includes('audio') || selectedModalities.includes('video');
    }
    return selectedModalities.includes(id);
  };

  const handleSelectColor = (hex: string | null): void => {
    const nextColor =
      hex && selectedColor?.toLowerCase() === hex.toLowerCase()
        ? null
        : hex
          ? hex.toUpperCase()
          : null;
    setSelectedColor(nextColor);
    setBrowseOffset(0);
    if (nextColor && (viewMode === 'clusters' || viewMode === 'map')) {
      setViewMode('grid');
    }
    if (isSearchMode) {
      triggerSearch({
        color_hex: nextColor,
        color_tolerance: nextColor ? colorTolerance : null,
      });
    } else if (!onBrowseAssets && nextColor) {
      // Fallback to search when browse callback is omitted (e.g. legacy host)
      triggerSearch({
        color_hex: nextColor,
        color_tolerance: colorTolerance,
      });
    }
  };

  const handleSelectFolder = (folder: string | null): void => {
    setSelectedFolder(folder);
    setBrowseOffset(0);
    if (isSearchMode) {
      triggerSearch({ folders: folder ? [folder] : [] });
    }
  };

  const handleSelectTag = (tag: string | null): void => {
    const nextTag =
      tag && selectedTag?.toLowerCase() === tag.toLowerCase() ? null : tag;
    setSelectedTag(nextTag);
    setBrowseOffset(0);
    if (nextTag && (viewMode === 'clusters' || viewMode === 'map')) {
      setViewMode('grid');
    }
    if (isSearchMode) {
      triggerSearch({ tag: nextTag });
    }
  };

  const handleToggleStarredOnly = (): void => {
    const next = !starredOnly;
    setStarredOnly(next);
    setBrowseOffset(0);
    if (next && (viewMode === 'clusters' || viewMode === 'map')) {
      setViewMode('grid');
    }
    if (isSearchMode) {
      triggerSearch({ starred_only: next });
    }
  };

  const handleToleranceChange = (value: number): void => {
    setColorTolerance(value);
    if (selectedColor && isSearchMode) {
      triggerSearch({ color_hex: selectedColor, color_tolerance: value });
    }
  };

  const handleFindSimilarHit = (hit: AiSearchHit): void => {
    setActiveRefFile(null);
    setActiveSimilarPath(hit.path);
    setDropZoneOpen(true);
    setHasExplicitSearch(true);
    if (viewMode === 'clusters' || viewMode === 'map') {
      setViewMode('grid');
    }
    void onFindSimilar(hit.path, {
      colorHex: selectedColor,
      limit: AI_DEFAULT_SEARCH_LIMIT,
    });
  };

  const handleClipboardImageClick = (): void => {
    setActiveRefFile(null);
    setActiveSimilarPath(null);
    setHasExplicitSearch(true);
    if (viewMode === 'clusters' || viewMode === 'map') {
      setViewMode('grid');
    }
    void onSearchClipboardImage({
      colorHex: selectedColor,
      limit: AI_DEFAULT_SEARCH_LIMIT,
    });
  };

  const handleClearReference = (): void => {
    setActiveRefFile(null);
    setActiveSimilarPath(null);
    if (query.trim()) {
      triggerSearch({ similar_to_path: null });
    } else {
      setHasExplicitSearch(false);
      setBrowseOffset(0);
    }
  };

  const handleResetAllFilters = (): void => {
    setQuery('');
    setSelectedModalities([]);
    setSelectedFolder(null);
    setSelectedColor(null);
    setSelectedTag(null);
    setStarredOnly(false);
    setActiveSimilarPath(null);
    setActiveRefFile(null);
    setShowWeakHits(false);
    setHasExplicitSearch(false);
    setBrowseOffset(0);
  };

  const handleGlobalDragEnter = (e: React.DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsGlobalDragging(true);
  };

  const handleGlobalDragOver = (e: React.DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  };

  const handleGlobalDragLeave = (): void => {
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsGlobalDragging(false);
    }
  };

  const handleGlobalDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsGlobalDragging(false);
    setIsDraggingImage(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleRunImageFile(file);
    }
  };

  const hasActiveFilterChips = Boolean(
    selectedColor ||
      selectedFolder ||
      selectedTag ||
      starredOnly ||
      selectedModalities.length > 0 ||
      activeSimilarPath ||
      activeRefFile,
  );

  const showDropZone = dropZoneOpen || Boolean(activeSimilarPath || activeRefFile);

  const renderThumbnailContent = (hit: AiSearchHit, imgClassName: string): React.JSX.Element => {
    const thumb = thumbnails[hit.path];
    if (thumb) {
      return (
        <img
          src={thumb}
          alt={hit.filename}
          className={imgClassName}
          loading="lazy"
          draggable={false}
        />
      );
    }
    return (
      <div className="velo-ai-card__placeholder" aria-hidden="true">
        <ModalityGlyph modality={hit.modality} />
        <span>{AI_MODALITY_LABELS[hit.modality]}</span>
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className={`velo-ai-studio${isGlobalDragging ? ' is-global-dragging' : ''} ${className}`.trim()}
      data-testid="ai-workbench-shell"
      onDragEnter={handleGlobalDragEnter}
      onDragOver={handleGlobalDragOver}
      onDragLeave={handleGlobalDragLeave}
      onDrop={handleGlobalDrop}
    >
      {/* Top Semantic & Multimodal Action Bar */}
      <div className="velo-ai-studio__toolbar">
        <div className="velo-ai-studio__search-row">
          <div className="velo-ai-studio__search-wrap">
            <svg
              className="velo-ai-search-input-wrap__icon"
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path d="M8 1.8l1.2 3 3 1.2-3 1.2L8 10.2l-1.2-3-3-1.2 3-1.2L8 1.8z" />
              <circle cx="12.5" cy="12" r="1.5" />
            </svg>
            <input
              ref={searchInputRef}
              type="text"
              className="velo-ai-search-input"
              aria-label="AI 多模态语义搜索"
              placeholder="描述画面、文档内容、颜色或直接 ⌘V 粘贴参考图…"
              value={query}
              onChange={handleQueryChange}
              onKeyDown={handleQueryKeyDown}
            />
            {query ? (
              <button
                type="button"
                className="velo-ai-clear-btn"
                aria-label="清空搜索词"
                onClick={handleClearQuery}
              >
                ×
              </button>
            ) : (
              <span className="velo-ai-studio__search-shortcut" aria-hidden="true">
                ⌘V 贴图
              </span>
            )}
          </div>

          <button
            type="button"
            className={`velo-ai-studio__image-toggle${showDropZone ? ' is-active' : ''}`}
            aria-expanded={showDropZone}
            onClick={() => setDropZoneOpen((prev) => !prev)}
            title="展开或收起以图搜图参考区"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2.5" />
              <circle cx="8.5" cy="9.5" r="1.5" />
              <path d="M21 15l-4.5-4.5L6 20" />
            </svg>
            <span>以图搜图</span>
          </button>

          <button
            type="button"
            className="velo-btn velo-btn--primary"
            disabled={isSearching || (!query.trim() && !selectedColor && !activeSimilarPath)}
            onClick={() => triggerSearch({}, true)}
          >
            {isSearching ? '搜索中…' : '语义搜索'}
          </button>
        </div>

        {/* Recent AI Search History Chips */}
        {recentQueries.length > 0 ? (
          <div className="velo-ai-recent-row" aria-label="最近 AI 搜索">
            <span className="velo-ai-recent-row__label">最近</span>
            {recentQueries.map((item) => (
              <button
                key={item}
                type="button"
                className="velo-ai-recent-chip"
                title={item}
                onClick={() => {
                  setQuery(item);
                  triggerSearch({ query: item }, true);
                }}
              >
                {item}
              </button>
            ))}
          </div>
        ) : null}

        {/* Modality Filter Pills (with live counts) + 4-Mode View Switcher + Sort */}
        <div className="velo-ai-filter-row">
          <div className="velo-ai-pills" role="group" aria-label="文件模态筛选">
            {MODALITY_FILTER_ITEMS.map((item) => {
              const active = isModalityPillActive(item.id);
              const count = getModalityFilterCount(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`velo-ai-pill${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => handleToggleModalityPill(item.id)}
                >
                  <span>{item.label}</span>
                  {count !== null ? (
                    <span className="velo-ai-pill__count">{count}</span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="velo-ai-mode-tabs" role="tablist" aria-label="AI 视觉视图切换">
            {VIEW_MODES.map((m) => {
              const active = viewMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  className={`velo-ai-mode-tabs__btn${active ? ' is-active' : ''}`}
                  aria-selected={active}
                  onClick={() => setViewMode(m.id)}
                >
                  <ViewModeIcon mode={m.id} />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>

          <div className="velo-ai-studio__sort-group">
            {!isSearchMode && (viewMode === 'grid' || viewMode === 'list') ? (
              <select
                className="velo-ai-select"
                aria-label="浏览排序"
                value={sort}
                onChange={(e) => {
                  setSort(e.target.value as AiBrowseSort);
                  setBrowseOffset(0);
                }}
              >
                <option value="recent">最近修改</option>
                <option value="name">按文件名</option>
                <option value="size">按文件大小</option>
              </select>
            ) : null}
            {hasActiveFilterChips ? (
              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-btn--xs"
                onClick={handleResetAllFilters}
              >
                重置筛选
              </button>
            ) : null}
          </div>
        </div>

        {/* Collapsible Image-to-Image Drop Zone */}
        {showDropZone ? (
          <div
            className={`velo-ai-dropzone${isDraggingImage ? ' is-dragging' : ''}`}
            data-testid="ai-image-dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingImage(true);
            }}
            onDragLeave={() => setIsDraggingImage(false)}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingImage(false);
              const file = e.dataTransfer.files?.[0];
              if (file) handleRunImageFile(file);
            }}
          >
            {activeSimilarPath && activeSimilarThumb ? (
              <img
                src={activeSimilarThumb}
                alt=""
                className="velo-ai-dropzone__thumb"
              />
            ) : activeRefFile?.previewUrl ? (
              <img
                src={activeRefFile.previewUrl}
                alt=""
                className="velo-ai-dropzone__thumb"
              />
            ) : null}

            <div className="velo-ai-dropzone__text">
              {activeSimilarPath ? (
                <>
                  <span className="velo-ai-dropzone__title" data-testid="ai-active-ref-chip">
                    正在查找相似款：{basenameOf(activeSimilarPath)}
                  </span>
                  <span className="velo-ai-dropzone__sub">可叠加主色色卡与模态筛选进一步缩小范围</span>
                </>
              ) : activeRefFile ? (
                <>
                  <span className="velo-ai-dropzone__title" data-testid="ai-active-ref-chip">
                    参考图：{activeRefFile.file.name}
                  </span>
                  <span className="velo-ai-dropzone__sub">拖入新图片或 ⌘V 粘贴可随时替换</span>
                </>
              ) : (
                <>
                  <span className="velo-ai-dropzone__title">拖拽参考图到此处以图搜图</span>
                  <span className="velo-ai-dropzone__sub">也可随时在工作台内按 ⌘V 直接粘贴剪贴板图片</span>
                </>
              )}
            </div>

            {activeSimilarPath || activeRefFile ? (
              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-btn--xs"
                aria-label="移除参考图"
                onClick={handleClearReference}
              >
                移除参考图
              </button>
            ) : null}
            <button
              type="button"
              className="velo-btn velo-btn--secondary velo-btn--xs"
              onClick={handleClipboardImageClick}
            >
              粘贴剪贴板图片
            </button>
            <button
              type="button"
              className="velo-btn velo-btn--secondary velo-btn--xs"
              onClick={() => fileInputRef.current?.click()}
            >
              选择参考图
            </button>
            <button
              type="button"
              className="velo-ai-clear-btn"
              aria-label="收起以图搜图"
              title="收起参考图区域"
              onClick={() => {
                if (activeSimilarPath || activeRefFile) {
                  handleClearReference();
                }
                setDropZoneOpen(false);
              }}
            >
              ×
            </button>
          </div>
        ) : null}

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          aria-label="上传参考图片文件"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleRunImageFile(file);
            e.target.value = '';
          }}
        />
      </div>

      {error ? (
        <div className="velo-ai-alert" style={{ margin: '8px 14px 0' }} role="alert">
          <span className="velo-ai-alert__text">{error}</span>
          {onClearError ? (
            <button
              type="button"
              className="velo-btn velo-btn--ghost velo-btn--xs"
              onClick={onClearError}
            >
              关闭
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Main Split-Pane Workspace */}
      <div className="velo-ai-split">
        <div className="velo-ai-split__canvas">
          {/* Status Meta Strip */}
          {isReadyToExplore && (viewMode === 'grid' || viewMode === 'list') ? (
            <div className="velo-ai-split__meta velo-tabular">
              <div className="velo-ai-split__meta-left">
                {isSearchMode && searchResponse ? (
                  <span>
                    语义检索命中 <strong>{searchResponse.hits.length}</strong> 项 ·{' '}
                    {searchResponse.elapsed_ms} ms
                    {searchResponse.used_semantic ? ' · 语义向量' : ''}
                    {searchResponse.used_keyword ? ' · 关键词' : ''}
                  </span>
                ) : browseResponse ? (
                  <span>
                    正在浏览 <strong>{browseResponse.hits.length}</strong> /{' '}
                    {browseResponse.total.toLocaleString()} 项 · {browseResponse.elapsed_ms} ms
                  </span>
                ) : (
                  <span>{isBrowsing ? '正在加载图库素材…' : '零查询视觉画廊已就绪'}</span>
                )}

                {selectedColor ? (
                  <span className="velo-ai-filter-chip">
                    <span
                      className="velo-ai-filter-chip__dot"
                      style={{ backgroundColor: selectedColor }}
                    />
                    <span>{selectedColor.toUpperCase()}</span>
                    <button
                      type="button"
                      className="velo-ai-filter-chip__x"
                      aria-label="清除主色筛选"
                      onClick={() => handleSelectColor(null)}
                    >
                      ×
                    </button>
                  </span>
                ) : null}
                {starredOnly ? (
                  <span className="velo-ai-filter-chip">
                    <span>★ 仅看收藏</span>
                    <button
                      type="button"
                      className="velo-ai-filter-chip__x"
                      aria-label="清除收藏筛选"
                      onClick={handleToggleStarredOnly}
                    >
                      ×
                    </button>
                  </span>
                ) : null}
                {selectedTag ? (
                  <span className="velo-ai-filter-chip">
                    <span>#{selectedTag}</span>
                    <button
                      type="button"
                      className="velo-ai-filter-chip__x"
                      aria-label="清除标签筛选"
                      onClick={() => handleSelectTag(null)}
                    >
                      ×
                    </button>
                  </span>
                ) : null}
                {hasOnlyWeakMatches ? (
                  <span className="velo-ai-badge velo-ai-badge--warn">
                    无高置信匹配 · 仅显示弱相关参考
                  </span>
                ) : null}
              </div>

              <span>
                {searchResponse
                  ? `向量库 ${searchResponse.total_vectors.toLocaleString()} 条`
                  : insights
                    ? `向量库 ${insights.vector_count.toLocaleString()} 条`
                    : ''}
              </span>
            </div>
          ) : null}

          <div
            className={`velo-ai-split__scroll${
              viewMode === 'map' && isReadyToExplore ? ' velo-ai-split__scroll--map' : ''
            }`}
          >
            {notEnabled ? (
              <div className="velo-ai-empty" data-testid="ai-empty-disabled">
                <div className="velo-ai-setup-card">
                  <span className="velo-ai-empty__icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24">
                      <path d="M12 3l2.2 5.3L19.5 10.5l-5.3 2.2L12 18l-2.2-5.3L4.5 10.5l5.3-2.2L12 3z" />
                    </svg>
                  </span>
                  <h3 className="velo-ai-empty__title">AI 多模态视觉工作台尚未启用</h3>
                  <p className="velo-ai-empty__desc">
                    Velo 默认保持零 AI 内存占用与极速文件名搜索。开启后即可体验实时视觉画廊、主色色卡云、相似款自动聚类与 2D 语义星图。
                  </p>
                  <div className="velo-ai-setup-card__actions">
                    {onOpenAiSettings ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--primary"
                        onClick={onOpenAiSettings}
                      >
                        前往 AI 设置开启
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : modelMissing ? (
              <div className="velo-ai-empty" data-testid="ai-empty-model-missing">
                <div className="velo-ai-setup-card">
                  <span className="velo-ai-empty__icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24">
                      <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />
                    </svg>
                  </span>
                  <h3 className="velo-ai-empty__title">尚未下载 EmbeddingGemma 2 模型</h3>
                  <p className="velo-ai-empty__desc">
                    需下载文本模型（{AI_MODEL_SIZES.textLabel}）及可选视觉/音频多模态模型（
                    {AI_MODEL_SIZES.mediaLabel}），支持 HuggingFace 与国内 hf-mirror 断点续传。
                  </p>
                  <div className="velo-ai-setup-card__actions">
                    {onOpenAiSettings ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--primary"
                        onClick={onOpenAiSettings}
                      >
                        前往下载模型
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : noIndexedFolders ? (
              <div className="velo-ai-empty" data-testid="ai-empty-no-folders">
                <div className="velo-ai-setup-card">
                  <span className="velo-ai-empty__icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24">
                      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                    </svg>
                  </span>
                  <h3 className="velo-ai-empty__title">还没有配置 AI 索引目录</h3>
                  <p className="velo-ai-empty__desc">
                    添加饰品图库、合同文档或下载目录后即可建立本地多模态向量索引，所有数据 100% 留在本机。
                  </p>
                  <div className="velo-ai-setup-card__actions">
                    {onOpenAiSettings ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--primary"
                        onClick={onOpenAiSettings}
                      >
                        配置索引目录
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : foldersButEmptyIndex ? (
              <div className="velo-ai-empty" data-testid="ai-empty-not-indexed">
                <div className="velo-ai-setup-card">
                  <span className="velo-ai-empty__icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24">
                      <path d="M4 12a8 8 0 1 0 2.3-5.6L4 8.7M4 4v4.7h4.7" />
                    </svg>
                  </span>
                  <h3 className="velo-ai-empty__title">已配置目录，等待建立首次索引</h3>
                  <p className="velo-ai-empty__desc">
                    已添加 {config.indexed_folders.length} 个目录。点击开始索引后即可在此直接浏览视觉画廊与色卡云。
                  </p>
                  <div className="velo-ai-setup-card__actions">
                    {onStartIndex ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--primary"
                        onClick={() => void onStartIndex()}
                      >
                        立即开始建立索引
                      </button>
                    ) : null}
                    {onOpenAiSettings ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--secondary"
                        onClick={onOpenAiSettings}
                      >
                        管理索引目录
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : (
              <>
                {/* Live Library Overview (hidden in map mode to maximize star-map canvas) */}
                {viewMode !== 'map' ? (
                  <AiLibraryOverview
                    insights={insights}
                    status={status}
                    indexProgress={indexProgress}
                    selectedModalities={selectedModalities}
                    selectedColorHex={selectedColor}
                    selectedFolder={selectedFolder}
                    selectedTag={selectedTag}
                    starredOnly={starredOnly}
                    autoWatchEnabled={Boolean(config.auto_watch_folders ?? true)}
                    isLoading={isLoadingInsights}
                    isRetrying={isRetryingFailed}
                    colorTolerance={colorTolerance}
                    compact={isSearchMode || viewMode === 'clusters'}
                    fallbackColorPresets={AI_COLOR_PRESETS}
                    onToggleModality={handleOverviewToggleModality}
                    onSelectColor={handleSelectColor}
                    onToleranceChange={handleToleranceChange}
                    onSelectFolder={handleSelectFolder}
                    onSelectTag={handleSelectTag}
                    onToggleStarredOnly={handleToggleStarredOnly}
                    onPauseIndex={onPauseIndex}
                    onResumeIndex={onResumeIndex}
                    onRetryFailed={onRetryFailed}
                  />
                ) : null}

                {viewMode === 'clusters' ? (
                  <AiClustersView
                    data={clustersResponse}
                    isLoading={isLoadingClusters}
                    threshold={clusterThreshold}
                    onThresholdChange={setClusterThreshold}
                    selectedPath={selectedHit?.path ?? null}
                    onSelectHit={setSelectedHit}
                    onOpenHit={onOpenHit}
                    onFindSimilar={handleFindSimilarHit}
                    onSelectColor={(hex) => handleSelectColor(hex)}
                    onCompareCluster={(members) => {
                      const paths = members.slice(0, 4).map((m) => m.path);
                      if (paths.length >= 2) {
                        setMultiSelectedPaths(paths);
                        setCompareOpen(true);
                      }
                    }}
                    error={error}
                    onRefresh={() =>
                      void onLoadClusters?.({
                        threshold: clusterThreshold,
                        min_size: 2,
                        max_clusters: 40,
                        modalities: selectedModalities,
                        folders: selectedFolder ? [selectedFolder] : [],
                      })
                    }
                  />
                ) : viewMode === 'map' ? (
                  <AiVisualMapView
                    data={visualMapResponse}
                    isLoading={isLoadingMap}
                    focusPath={mapFocusPath}
                    onFocusChange={setMapFocusPath}
                    onSelectHit={setSelectedHit}
                    onOpenHit={onOpenHit}
                    error={error}
                    onRefresh={() =>
                      void onLoadVisualMap?.({
                        modalities: selectedModalities,
                        folders: selectedFolder ? [selectedFolder] : [],
                        limit: 600,
                        focus_path: mapFocusPath,
                        neighbor_k: 8,
                      })
                    }
                  />
                ) : (isSearching || isBrowsing) && displayedHits.length === 0 ? (
                  <div className="velo-ai-shimmer" aria-busy="true" aria-label="正在加载结果">
                    {Array.from({ length: 8 }).map((_, i) => (
                      <div key={i} className="velo-ai-shimmer__card" />
                    ))}
                  </div>
                ) : displayedHits.length === 0 ? (
                  <div className="velo-ai-empty">
                    <h3 className="velo-ai-empty__title">
                      {isSearchMode ? '未找到匹配结果' : '当前筛选条件下暂无素材'}
                    </h3>
                    <p className="velo-ai-empty__desc">
                      {isSearchMode
                        ? '可以尝试放宽主色色差 ΔE、切换文件模态筛选，或换用更简短的描述词。'
                        : '点击下方示例词开始语义检索，或重置筛选条件浏览全部图库素材。'}
                    </p>
                    <div className="velo-ai-examples">
                      {hasActiveFilterChips ? (
                        <button
                          type="button"
                          className="velo-btn velo-btn--secondary velo-btn--xs"
                          onClick={handleResetAllFilters}
                        >
                          重置筛选
                        </button>
                      ) : null}
                      {QUICK_EXAMPLES.map((example) => (
                        <button
                          key={example}
                          type="button"
                          className="velo-ai-pill"
                          onClick={() => {
                            setQuery(example);
                            triggerSearch({ query: example }, true);
                          }}
                        >
                          {example}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : viewMode === 'grid' ? (
                  <>
                    <div className="velo-ai-gallery" data-testid="ai-results-grid">
                      {visibleHits.map((hit) => {
                        const locBadge = formatLocationBadge(hit);
                        const matchTier = isSearchMode ? computeMatchTier(hit) : null;
                        const isSelected = activeInspectorHit?.path === hit.path;
                        const isChecked = multiSelectedSet.has(hit.path);
                        const folder = parentFolderName(hit.path);
                        return (
                          <article
                            key={`${hit.path}-${hit.loc ?? 'root'}`}
                            className={`velo-ai-gcard${isSelected ? ' is-selected' : ''}${
                              isChecked ? ' is-checked' : ''
                            }`}
                            data-testid="ai-gallery-card"
                            onClick={(e) => {
                              if (e.metaKey || e.ctrlKey) {
                                e.preventDefault();
                                toggleMultiSelect(hit.path);
                                return;
                              }
                              setSelectedHit(hit);
                            }}
                            onDoubleClick={() => void onOpenHit(hit)}
                          >
                            <div className="velo-ai-gcard__media">
                              {renderThumbnailContent(hit, 'velo-ai-gcard__img')}

                              <button
                                type="button"
                                className={`velo-ai-gcard__check${isChecked ? ' is-checked' : ''}`}
                                aria-label={isChecked ? `取消多选 ${hit.filename}` : `多选 ${hit.filename}`}
                                aria-pressed={isChecked}
                                title="勾选以并排对比或批量打标签（也可 ⌘+点击）"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleMultiSelect(hit.path);
                                }}
                              >
                                {isChecked ? '✓' : ''}
                              </button>

                              {onSaveAnnotation ? (
                                <button
                                  type="button"
                                  className={`velo-ai-gcard__star-btn${
                                    hit.starred ? ' is-starred' : ''
                                  }`}
                                  aria-label={
                                    hit.starred
                                      ? `取消收藏 ${hit.filename}`
                                      : `收藏 ${hit.filename}`
                                  }
                                  aria-pressed={Boolean(hit.starred)}
                                  title={hit.starred ? '已收藏（点击取消）' : '加入收藏'}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleSaveInspectorAnnotation(hit.path, {
                                      tags: hit.tags ?? [],
                                      note: hit.note ?? null,
                                      starred: !hit.starred,
                                    });
                                  }}
                                >
                                  {hit.starred ? '★' : '☆'}
                                </button>
                              ) : hit.starred ? (
                                <span
                                  className="velo-ai-gcard__star"
                                  title="已收藏"
                                  aria-label="已收藏"
                                >
                                  ★
                                </span>
                              ) : null}

                              {(matchTier || locBadge) ? (
                                <div className="velo-ai-gcard__top-overlay">
                                  {matchTier ? (
                                    <span
                                      className={matchTier.className}
                                      title={matchTier.title}
                                    >
                                      {matchTier.label}
                                    </span>
                                  ) : null}
                                  {locBadge ? (
                                    <span className="velo-ai-loc-pill">{locBadge}</span>
                                  ) : null}
                                </div>
                              ) : null}

                              {hit.dominant_colors.length > 0 ? (
                                <div className="velo-ai-card__dots velo-ai-card__dots--interactive">
                                  {hit.dominant_colors.slice(0, 5).map((c) => {
                                    const active =
                                      selectedColor?.toLowerCase() === c.hex.toLowerCase();
                                    return (
                                      <button
                                        key={`${hit.path}-${c.hex}`}
                                        type="button"
                                        className={`velo-ai-dot-btn${active ? ' is-active' : ''}`}
                                        style={{ backgroundColor: c.hex }}
                                        title={`按主色 ${c.hex.toUpperCase()} 筛选`}
                                        aria-label={`按主色 ${c.hex.toUpperCase()} 筛选`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleSelectColor(c.hex);
                                        }}
                                      />
                                    );
                                  })}
                                </div>
                              ) : null}

                              <div className="velo-ai-gcard__hover-bar">
                                <button
                                  type="button"
                                  className="velo-ai-glass-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleFindSimilarHit(hit);
                                  }}
                                >
                                  找相似款
                                </button>
                                {hit.modality === 'image' && onCopyImage ? (
                                  <button
                                    type="button"
                                    className="velo-ai-glass-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void onCopyImage(hit);
                                    }}
                                  >
                                    复制图片
                                  </button>
                                ) : null}
                              </div>
                            </div>

                            <div className="velo-ai-gcard__body">
                              <div className="velo-ai-gcard__title" title={hit.filename}>
                                {renderHighlightedText(hit.filename, highlightTerms)}
                              </div>
                              {hit.tags && hit.tags.length > 0 ? (
                                <div className="velo-ai-gcard__tags">
                                  {hit.tags.slice(0, 3).map((tag) => (
                                    <button
                                      key={tag}
                                      type="button"
                                      className="velo-ai-tag-chip velo-ai-tag-chip--xs"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleSelectTag(tag);
                                      }}
                                    >
                                      #{tag}
                                    </button>
                                  ))}
                                </div>
                              ) : null}
                              <div className="velo-ai-gcard__meta">
                                <span className="velo-ai-gcard__folder" title={hit.path}>
                                  {folder || AI_MODALITY_LABELS[hit.modality]}
                                </span>
                                {hit.match_sources[0] ? (
                                  <span
                                    className={`velo-ai-source-badge${
                                      hit.match_sources[0] === 'semantic' ||
                                      hit.match_sources[0] === 'visual_similar'
                                        ? ' velo-ai-source-badge--semantic'
                                        : hit.match_sources[0] === 'color'
                                          ? ' velo-ai-source-badge--color'
                                          : ''
                                    }`}
                                  >
                                    {formatMatchSource(hit.match_sources[0], hit.modality)}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>

                    {isSearchMode && weakTailCount > 0 ? (
                      <div className="velo-ai-weak-fold">
                        <button
                          type="button"
                          className="velo-btn velo-btn--secondary velo-btn--xs"
                          data-testid="ai-weak-fold-btn"
                          onClick={() => setShowWeakHits((prev) => !prev)}
                        >
                          {showWeakHits
                            ? `收起 ${weakTailCount} 条弱相关结果`
                            : `展开 ${weakTailCount} 条弱相关结果`}
                        </button>
                      </div>
                    ) : null}

                    {!isSearchMode && browseResponse?.has_more ? (
                      <div className="velo-ai-load-more">
                        <button
                          type="button"
                          className="velo-btn velo-btn--secondary"
                          disabled={isBrowsing}
                          onClick={() => setBrowseOffset((prev) => prev + DEFAULT_BROWSE_LIMIT)}
                        >
                          {isBrowsing ? '加载中…' : '加载下一页'}
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <div className="velo-ai-list" data-testid="ai-results-list">
                      {visibleHits.map((hit) => {
                        const locBadge = formatLocationBadge(hit);
                        const matchTier = isSearchMode ? computeMatchTier(hit) : null;
                        const displayExcerpt =
                          hit.modality === 'code'
                            ? hit.excerpt
                            : sanitizeDisplayExcerpt(hit.excerpt);
                        const isSelected = activeInspectorHit?.path === hit.path;
                        const isChecked = multiSelectedSet.has(hit.path);
                        return (
                          <article
                            key={`${hit.path}-${hit.loc ?? 'root'}`}
                            className={`velo-ai-lrow${isSelected ? ' is-selected' : ''}${
                              isChecked ? ' is-checked' : ''
                            }`}
                            data-testid="ai-list-row"
                            onClick={(e) => {
                              if (e.metaKey || e.ctrlKey) {
                                e.preventDefault();
                                toggleMultiSelect(hit.path);
                                return;
                              }
                              setSelectedHit(hit);
                            }}
                            onDoubleClick={() => void onOpenHit(hit)}
                          >
                            <button
                              type="button"
                              className={`velo-ai-lrow__check${isChecked ? ' is-checked' : ''}`}
                              aria-label={isChecked ? `取消多选 ${hit.filename}` : `多选 ${hit.filename}`}
                              aria-pressed={isChecked}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleMultiSelect(hit.path);
                              }}
                            >
                              {isChecked ? '✓' : ''}
                            </button>

                            <div className="velo-ai-lrow__thumb">
                              {renderThumbnailContent(hit, 'velo-ai-card__img')}
                            </div>

                            <div className="velo-ai-list-item__content">
                              <div className="velo-ai-list-item__top">
                                <span className="velo-ai-card__title" title={hit.filename}>
                                  {hit.starred ? '★ ' : ''}
                                  {renderHighlightedText(hit.filename, highlightTerms)}
                                </span>
                                {matchTier ? (
                                  <span className={matchTier.className} title={matchTier.title}>
                                    {matchTier.label}
                                  </span>
                                ) : null}
                                {hit.dominant_colors.length > 0 ? (
                                  <span className="velo-ai-list-item__dots">
                                    {hit.dominant_colors.slice(0, 5).map((c) => (
                                      <button
                                        key={`${hit.path}-${c.hex}`}
                                        type="button"
                                        className="velo-ai-dot-btn"
                                        style={{ backgroundColor: c.hex }}
                                        title={`按主色 ${c.hex.toUpperCase()} 筛选`}
                                        aria-label={`按主色 ${c.hex.toUpperCase()} 筛选`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleSelectColor(c.hex);
                                        }}
                                      />
                                    ))}
                                  </span>
                                ) : null}
                                {hit.match_sources.map((src) => (
                                  <span
                                    key={src}
                                    className={`velo-ai-source-badge${
                                      src === 'semantic' || src === 'visual_similar'
                                        ? ' velo-ai-source-badge--semantic'
                                        : src === 'color'
                                          ? ' velo-ai-source-badge--color'
                                          : ''
                                    }`}
                                  >
                                    {formatMatchSource(src, hit.modality)}
                                  </span>
                                ))}
                                {locBadge ? (
                                  <span className="velo-ai-source-badge">{locBadge}</span>
                                ) : null}
                                {hit.tags?.slice(0, 3).map((tag) => (
                                  <button
                                    key={tag}
                                    type="button"
                                    className="velo-ai-tag-chip velo-ai-tag-chip--xs"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleSelectTag(tag);
                                    }}
                                  >
                                    #{tag}
                                  </button>
                                ))}
                              </div>
                              <div className="velo-ai-card__path" title={hit.path}>
                                {hit.path}
                              </div>
                              {displayExcerpt ? (
                                <div className="velo-ai-card__excerpt">
                                  {renderHighlightedText(displayExcerpt, highlightTerms)}
                                </div>
                              ) : null}
                            </div>

                            <div className="velo-ai-list-item__actions">
                              <button
                                type="button"
                                className="velo-btn velo-btn--secondary velo-btn--xs"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleFindSimilarHit(hit);
                                }}
                              >
                                找相似款
                              </button>
                              {hit.modality === 'image' && onCopyImage ? (
                                <button
                                  type="button"
                                  className="velo-btn velo-btn--ghost velo-btn--xs"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void onCopyImage(hit);
                                  }}
                                >
                                  复制图片
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="velo-btn velo-btn--ghost velo-btn--xs"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void onOpenHit(hit);
                                }}
                              >
                                打开/跳页
                              </button>
                              {onRevealInFinder ? (
                                <button
                                  type="button"
                                  className="velo-btn velo-btn--ghost velo-btn--xs"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void onRevealInFinder(hit);
                                  }}
                                >
                                  访达定位
                                </button>
                              ) : null}
                            </div>
                          </article>
                        );
                      })}
                    </div>

                    {isSearchMode && weakTailCount > 0 ? (
                      <div className="velo-ai-weak-fold">
                        <button
                          type="button"
                          className="velo-btn velo-btn--secondary velo-btn--xs"
                          data-testid="ai-weak-fold-btn"
                          onClick={() => setShowWeakHits((prev) => !prev)}
                        >
                          {showWeakHits
                            ? `收起 ${weakTailCount} 条弱相关结果`
                            : `展开 ${weakTailCount} 条弱相关结果`}
                        </button>
                      </div>
                    ) : null}

                    {!isSearchMode && browseResponse?.has_more ? (
                      <div className="velo-ai-load-more">
                        <button
                          type="button"
                          className="velo-btn velo-btn--secondary"
                          disabled={isBrowsing}
                          onClick={() => setBrowseOffset((prev) => prev + DEFAULT_BROWSE_LIMIT)}
                        >
                          {isBrowsing ? '加载中…' : '加载下一页'}
                        </button>
                      </div>
                    ) : null}
                  </>
                )}
              </>
            )}
          </div>

          {/* Floating Multi-Select Batch Action Bar */}
          {multiSelectedPaths.length > 0 && isReadyToExplore ? (
            <div className="velo-ai-batch-bar" data-testid="ai-batch-bar" role="region" aria-label="多选批量操作">
              <span className="velo-ai-batch-bar__count">
                已选 <strong>{multiSelectedPaths.length}</strong> 项
              </span>
              {batchNotice ? (
                <span className="velo-ai-badge velo-ai-badge--ready">{batchNotice}</span>
              ) : null}

              <button
                type="button"
                className="velo-btn velo-btn--primary velo-btn--xs"
                disabled={multiSelectedHits.length < 2}
                title={
                  multiSelectedHits.length < 2
                    ? '至少勾选 2 项即可并排对比（最多 4 项）'
                    : '并排对比所选素材'
                }
                onClick={() => setCompareOpen(true)}
              >
                并排对比 ({Math.min(multiSelectedHits.length, 4)}张)
              </button>

              {onBatchAddTag ? (
                <div className="velo-ai-batch-bar__tag-group">
                  <input
                    type="text"
                    className="velo-ai-input velo-ai-batch-bar__tag-input"
                    aria-label="批量添加标签"
                    placeholder="批量打标签如 掐丝珐琅…"
                    value={batchTagInput}
                    onChange={(e) => setBatchTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleBatchAddTagSubmit();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    disabled={!batchTagInput.trim()}
                    onClick={() => void handleBatchAddTagSubmit()}
                  >
                    打标签
                  </button>
                </div>
              ) : null}

              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-btn--xs"
                onClick={() => void handleCopyBatchPaths()}
              >
                复制路径
              </button>
              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-btn--xs"
                onClick={() => {
                  setMultiSelectedPaths([]);
                  setCompareOpen(false);
                }}
              >
                取消多选
              </button>
            </div>
          ) : null}
        </div>

        {/* Split-Pane Inspector Drawer */}
        {activeInspectorHit && isReadyToExplore ? (
          <div className="velo-ai-split__inspector" data-testid="ai-inspector-pane">
            <AiResultInspector
              hit={activeInspectorHit}
              selectedColorHex={selectedColor}
              highlightTerms={highlightTerms}
              onClose={() => setSelectedHit(null)}
              onSelectColor={(hex) => handleSelectColor(hex)}
              onSelectTag={(tag) => handleSelectTag(tag)}
              onFilterFolder={(folderPath) => {
                setSelectedFolder(folderPath);
                setBrowseOffset(0);
                setViewMode('grid');
                if (isSearchMode) {
                  triggerSearch({ folders: [folderPath] });
                }
              }}
              onSaveAnnotation={onSaveAnnotation ? handleSaveInspectorAnnotation : undefined}
              onFindSimilar={(hit) => handleFindSimilarHit(hit)}
              onCopyImage={onCopyImage}
              onOpenHit={onOpenHit}
              onQuickLook={onQuickLook}
              onRevealInFinder={onRevealInFinder}
            />
          </div>
        ) : null}
      </div>

      {/* Side-by-Side Visual Compare Modal (2–4 selected items) */}
      {isCompareModalOpen ? (
        <AiCompareModal
          items={multiSelectedHits}
          onClose={() => setCompareOpen(false)}
          onRemoveItem={(path) => {
            setMultiSelectedPaths((prev) => {
              const next = prev.filter((p) => p !== path);
              if (next.length < 2) setCompareOpen(false);
              return next;
            });
          }}
          onOpenHit={onOpenHit}
          onCopyImage={onCopyImage}
          onFindSimilar={handleFindSimilarHit}
          onSelectColor={(hex) => handleSelectColor(hex)}
          onToggleStar={
            onSaveAnnotation
              ? (hit) => {
                  void handleSaveInspectorAnnotation(hit.path, {
                    tags: hit.tags ?? [],
                    note: hit.note ?? null,
                    starred: !hit.starred,
                  });
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

export default AiWorkbenchShell;
