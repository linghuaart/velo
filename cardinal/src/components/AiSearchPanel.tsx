import React, { useCallback, useEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import {
  AI_COLOR_PRESETS,
  AI_DEFAULT_COLOR_TOLERANCE,
  AI_DEFAULT_SEARCH_LIMIT,
  AI_MODALITY_LABELS,
  AI_MODEL_SIZES,
  createEmptyAiSearchRequest,
  type AiConfig,
  type AiModuleStatus,
  type AiSearchHit,
  type AiSearchRequest,
  type AiSearchResponse,
  type FileModality,
  type MatchSource,
} from '../types/ai';
import './AiModule.css';

export type AiSearchPanelProps = {
  config: AiConfig;
  status: AiModuleStatus | null;
  searchResponse: AiSearchResponse | null;
  isSearching: boolean;
  error?: string | null;
  onClearError?: () => void;
  onSearch: (request: AiSearchRequest) => Promise<void> | void;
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
  onCopyImage?: (hit: AiSearchHit) => Promise<void> | void;
  onRevealInFinder?: (hit: AiSearchHit) => Promise<void> | void;
  onOpenAiSettings?: () => void;
  initialQuery?: string;
  initialSimilarPath?: string | null;
  initialViewMode?: 'grid' | 'list';
  className?: string;
};

const MODALITY_FILTER_ITEMS: readonly { id: FileModality | 'all'; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'image', label: '图片' },
  { id: 'document', label: '文档' },
  { id: 'pdf', label: 'PDF' },
  { id: 'audio', label: '音视频' },
  { id: 'code', label: '代码' },
  { id: 'web_clip', label: '网页剪藏' },
];

const QUICK_EXAMPLES: readonly string[] = [
  '蓝绿渐变蝴蝶珐琅耳钉',
  '上周合同报价单',
  '播客讲睡眠的片段',
];

function safeAssetUrl(path: string): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const win = window as unknown as Record<string, unknown>;
    if (win.__TAURI_INTERNALS__ || win.__TAURI__) {
      return convertFileSrc(path);
    }
    return null;
  } catch {
    return null;
  }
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
  if (hit.modality === 'pdf') {
    return `第 ${Math.max(1, Math.round(hit.loc))} 页`;
  }
  if (hit.modality === 'audio' || hit.modality === 'video') {
    return formatTimestamp(hit.loc);
  }
  if (hit.modality === 'code') {
    return `L${Math.max(1, Math.round(hit.loc))}`;
  }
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

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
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

function HitThumbnail({
  hit,
  className,
}: {
  hit: AiSearchHit;
  className: string;
}): React.JSX.Element {
  const [imgFailed, setImgFailed] = useState(false);
  const src = hit.modality === 'image' ? safeAssetUrl(hit.path) : null;

  useEffect(() => {
    setImgFailed(false);
  }, [hit.path]);

  if (src && !imgFailed) {
    return (
      <img
        src={src}
        alt={hit.filename}
        className={className}
        loading="lazy"
        onError={() => setImgFailed(true)}
      />
    );
  }

  return (
    <div className="velo-ai-card__placeholder" aria-hidden="true">
      <ModalityGlyph modality={hit.modality} />
      <span>{AI_MODALITY_LABELS[hit.modality]}</span>
    </div>
  );
}

export function AiSearchPanel({
  config,
  status,
  searchResponse,
  isSearching,
  error = null,
  onClearError,
  onSearch,
  onFindSimilar,
  onSearchByImageFile,
  onSearchClipboardImage,
  onOpenHit,
  onCopyImage,
  onRevealInFinder,
  onOpenAiSettings,
  initialQuery = '',
  initialSimilarPath = null,
  initialViewMode = 'grid',
  className = '',
}: AiSearchPanelProps): React.JSX.Element {
  const [query, setQuery] = useState<string>(initialQuery);
  const [selectedModalities, setSelectedModalities] = useState<FileModality[]>([]);
  const [selectedColor, setSelectedColor] = useState<string | null>(null);
  const [colorTolerance, setColorTolerance] = useState<number>(AI_DEFAULT_COLOR_TOLERANCE);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>(initialViewMode);
  const [isDraggingImage, setIsDraggingImage] = useState<boolean>(false);
  const [activeSimilarPath, setActiveSimilarPath] = useState<string | null>(initialSimilarPath);
  const [activeRefFile, setActiveRefFile] = useState<{
    file: File;
    previewUrl: string | null;
  } | null>(null);
  const [hasSearched, setHasSearched] = useState<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const debounceTimerRef = useRef<number | null>(null);

  const buildRequest = useCallback(
    (overrides: Partial<AiSearchRequest> = {}): AiSearchRequest => {
      const nextColor = overrides.color_hex !== undefined ? overrides.color_hex : selectedColor;
      const nextModalities =
        overrides.modalities !== undefined ? overrides.modalities : selectedModalities;
      const nextQuery = overrides.query !== undefined ? overrides.query : query;
      return createEmptyAiSearchRequest({
        query: nextQuery.trim(),
        modalities: nextModalities,
        color_hex: nextColor,
        color_tolerance: nextColor ? colorTolerance : null,
        similar_to_path:
          overrides.similar_to_path !== undefined ? overrides.similar_to_path : activeSimilarPath,
        code_only: nextModalities.length === 1 && nextModalities[0] === 'code',
        mrl_dim: config.mrl_dim,
        limit: AI_DEFAULT_SEARCH_LIMIT,
        ...overrides,
      });
    },
    [activeSimilarPath, colorTolerance, config.mrl_dim, query, selectedColor, selectedModalities],
  );

  const triggerSearch = useCallback(
    (overrides: Partial<AiSearchRequest> = {}) => {
      const req = buildRequest(overrides);
      if (
        !req.query &&
        !req.color_hex &&
        !req.similar_to_path &&
        !req.query_image_base64
      ) {
        return;
      }
      setHasSearched(true);
      void onSearch(req);
    },
    [buildRequest, onSearch],
  );

  useEffect(() => {
    if (initialSimilarPath) {
      setActiveSimilarPath(initialSimilarPath);
      setHasSearched(true);
      void onFindSimilar(initialSimilarPath, {
        colorHex: selectedColor,
        limit: AI_DEFAULT_SEARCH_LIMIT,
      });
    }
    // Only react when initialSimilarPath changes externally.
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

  const handleQueryChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const next = e.target.value;
    setQuery(next);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    if (next.trim().length > 0) {
      debounceTimerRef.current = window.setTimeout(() => {
        triggerSearch({ query: next });
      }, 320);
    }
  };

  const handleQueryKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      triggerSearch({ query });
    }
  };

  const handleToggleModality = (id: FileModality | 'all'): void => {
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
    if (query.trim() || selectedColor || activeSimilarPath) {
      triggerSearch({ modalities: next });
    }
  };

  const isModalityActive = (id: FileModality | 'all'): boolean => {
    if (id === 'all') return selectedModalities.length === 0;
    if (id === 'audio') {
      return selectedModalities.includes('audio') || selectedModalities.includes('video');
    }
    return selectedModalities.includes(id);
  };

  const handleSelectColor = (hex: string): void => {
    const nextColor = selectedColor?.toLowerCase() === hex.toLowerCase() ? null : hex;
    setSelectedColor(nextColor);
    if (nextColor || query.trim() || activeSimilarPath) {
      triggerSearch({ color_hex: nextColor, color_tolerance: nextColor ? colorTolerance : null });
    }
  };

  const handleClearColor = (): void => {
    setSelectedColor(null);
    if (query.trim() || activeSimilarPath) {
      triggerSearch({ color_hex: null, color_tolerance: null });
    }
  };

  const handleToleranceChange = (value: number): void => {
    setColorTolerance(value);
    if (selectedColor) {
      triggerSearch({ color_hex: selectedColor, color_tolerance: value });
    }
  };

  const handleRunImageFile = (file: File): void => {
    if (!file.type.startsWith('image/')) return;
    let previewUrl: string | null = null;
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      previewUrl = URL.createObjectURL(file);
    }
    setActiveSimilarPath(null);
    setActiveRefFile({ file, previewUrl });
    setHasSearched(true);
    void onSearchByImageFile(file, {
      colorHex: selectedColor,
      colorTolerance: selectedColor ? colorTolerance : null,
      modalities: selectedModalities.length > 0 ? selectedModalities : ['image'],
      limit: AI_DEFAULT_SEARCH_LIMIT,
    });
  };

  const handleFindSimilarHit = (hit: AiSearchHit): void => {
    setActiveRefFile(null);
    setActiveSimilarPath(hit.path);
    setHasSearched(true);
    void onFindSimilar(hit.path, {
      colorHex: selectedColor,
      limit: AI_DEFAULT_SEARCH_LIMIT,
    });
  };

  const handleClipboardImageClick = (): void => {
    setActiveRefFile(null);
    setActiveSimilarPath(null);
    setHasSearched(true);
    void onSearchClipboardImage({
      colorHex: selectedColor,
      limit: AI_DEFAULT_SEARCH_LIMIT,
    });
  };

  const handleClearReference = (): void => {
    setActiveRefFile(null);
    setActiveSimilarPath(null);
    if (query.trim() || selectedColor) {
      triggerSearch({ similar_to_path: null });
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    setIsDraggingImage(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleRunImageFile(file);
    }
  };

  const hits = searchResponse?.hits ?? [];
  const notEnabled = !config.enabled;
  const modelMissing = config.enabled && status !== null && !status.text_model_ready;
  const noIndexedFolders =
    config.enabled &&
    !modelMissing &&
    config.indexed_folders.length === 0 &&
    (status?.stats.indexed_files ?? 0) === 0;

  return (
    <div className={`velo-ai-panel ${className}`.trim()} data-testid="ai-search-panel">
      {/* Top Semantic Toolbar */}
      <div className="velo-ai-panel__toolbar">
        <div className="velo-ai-search-row">
          <div className="velo-ai-search-input-wrap">
            <svg
              className="velo-ai-search-input-wrap__icon"
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <path d="M8 1.8l1.2 3 3 1.2-3 1.2L8 10.2l-1.2-3-3-1.2 3-1.2L8 1.8z" />
              <circle cx="12.5" cy="12" r="1.5" />
            </svg>
            <input
              type="text"
              className="velo-ai-search-input"
              aria-label="AI 多模态语义搜索"
              placeholder="蓝绿渐变蝴蝶珐琅耳钉 / 上周合同报价单 / 播客讲睡眠的片段"
              value={query}
              onChange={handleQueryChange}
              onKeyDown={handleQueryKeyDown}
            />
            {query ? (
              <button
                type="button"
                className="velo-ai-clear-btn"
                aria-label="清空搜索词"
                onClick={() => setQuery('')}
              >
                ×
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="velo-btn velo-btn--primary"
            disabled={isSearching || (!query.trim() && !selectedColor && !activeSimilarPath)}
            onClick={() => triggerSearch()}
          >
            {isSearching ? '搜索中…' : '语义搜索'}
          </button>
        </div>

        {/* Modality Filter Pills + View Switcher */}
        <div className="velo-ai-filter-row">
          <div className="velo-ai-pills" role="group" aria-label="文件模态筛选">
            {MODALITY_FILTER_ITEMS.map((item) => {
              const active = isModalityActive(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`velo-ai-pill${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => handleToggleModality(item.id)}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="velo-segmented" role="group" aria-label="结果视图切换">
            <button
              type="button"
              className={`velo-segmented__btn${viewMode === 'grid' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'grid'}
              onClick={() => setViewMode('grid')}
            >
              网格
            </button>
            <button
              type="button"
              className={`velo-segmented__btn${viewMode === 'list' ? ' is-active' : ''}`}
              aria-pressed={viewMode === 'list'}
              onClick={() => setViewMode('list')}
            >
              列表
            </button>
          </div>
        </div>

        {/* 主色色卡栏 (Color Swatch Bar) */}
        <div className="velo-ai-color-bar" aria-label="主色色卡筛选">
          <span className="velo-ai-color-bar__label">主色色卡</span>
          <div className="velo-ai-swatches">
            {AI_COLOR_PRESETS.map((preset) => {
              const isSelected = selectedColor?.toLowerCase() === preset.hex.toLowerCase();
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`velo-ai-swatch${preset.isLight ? ' velo-ai-swatch--light' : ''}${
                    isSelected ? ' is-active' : ''
                  }`}
                  style={{ backgroundColor: preset.hex }}
                  title={`${preset.label} (${preset.hex})`}
                  aria-label={`${preset.label} ${preset.hex}`}
                  aria-pressed={isSelected}
                  onClick={() => handleSelectColor(preset.hex)}
                />
              );
            })}
            <input
              type="color"
              className="velo-ai-color-picker"
              aria-label="自定义主色"
              title="自定义主色"
              value={selectedColor ?? '#1A7F8E'}
              onChange={(e) => handleSelectColor(e.target.value.toUpperCase())}
            />
            {selectedColor ? (
              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-btn--xs"
                onClick={handleClearColor}
              >
                清除颜色
              </button>
            ) : null}
          </div>
          <label className="velo-ai-tolerance">
            <span>色差 ΔE {colorTolerance}</span>
            <input
              type="range"
              min={8}
              max={60}
              step={2}
              aria-label="色差容差"
              value={colorTolerance}
              onChange={(e) => handleToleranceChange(Number(e.target.value))}
            />
          </label>
        </div>

        {/* 以图搜图区 (Image-to-Image Strip) */}
        <div
          className={`velo-ai-image-strip${isDraggingImage ? ' is-dragging' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingImage(true);
          }}
          onDragLeave={() => setIsDraggingImage(false)}
          onDrop={handleDrop}
        >
          <span className="velo-ai-image-strip__hint">
            拖拽参考图到此处以图搜图（可与主色色卡组合筛选）
          </span>
          {activeSimilarPath ? (
            <span className="velo-ai-ref-chip" data-testid="ai-active-ref-chip">
              {safeAssetUrl(activeSimilarPath) ? (
                <img
                  src={safeAssetUrl(activeSimilarPath) ?? undefined}
                  alt=""
                  className="velo-ai-ref-chip__thumb"
                />
              ) : null}
              <span className="velo-ai-ref-chip__name" title={activeSimilarPath}>
                相似：{basenameOf(activeSimilarPath)}
              </span>
              <button
                type="button"
                className="velo-ai-ref-chip__remove"
                aria-label="移除参考图"
                onClick={handleClearReference}
              >
                ×
              </button>
            </span>
          ) : null}
          {activeRefFile ? (
            <span className="velo-ai-ref-chip" data-testid="ai-active-ref-chip">
              {activeRefFile.previewUrl ? (
                <img
                  src={activeRefFile.previewUrl}
                  alt=""
                  className="velo-ai-ref-chip__thumb"
                />
              ) : null}
              <span className="velo-ai-ref-chip__name">{activeRefFile.file.name}</span>
              <button
                type="button"
                className="velo-ai-ref-chip__remove"
                aria-label="移除参考图"
                onClick={handleClearReference}
              >
                ×
              </button>
            </span>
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

      {/* Meta Stats Bar */}
      {searchResponse ? (
        <div className="velo-ai-panel__meta velo-tabular">
          <span>
            命中 {searchResponse.hits.length} 项 · 耗时 {searchResponse.elapsed_ms} ms
            {searchResponse.used_semantic ? ' · 语义向量' : ''}
            {searchResponse.used_keyword ? ' · 中文关键词' : ''}
          </span>
          <span>向量库共 {searchResponse.total_vectors.toLocaleString()} 条</span>
        </div>
      ) : null}

      {/* Main Content / Guided Empty States */}
      <div className="velo-ai-results-scroll">
        {notEnabled ? (
          <div className="velo-ai-empty" data-testid="ai-empty-disabled">
            <span className="velo-ai-empty__icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M12 3l2.2 5.3L19.5 10.5l-5.3 2.2L12 18l-2.2-5.3L4.5 10.5l5.3-2.2L12 3z" />
              </svg>
            </span>
            <h3 className="velo-ai-empty__title">AI 多模态搜索尚未启用</h3>
            <p className="velo-ai-empty__desc">
              Velo 默认保持零 AI 内存占用与 9ms 极速文件名搜索。如需使用语义搜索、以图搜图或主色色卡检索，请前往设置手动开启。
            </p>
            {onOpenAiSettings ? (
              <button type="button" className="velo-btn velo-btn--primary" onClick={onOpenAiSettings}>
                前往 AI 设置开启
              </button>
            ) : null}
          </div>
        ) : modelMissing ? (
          <div className="velo-ai-empty" data-testid="ai-empty-model-missing">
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
            {onOpenAiSettings ? (
              <button type="button" className="velo-btn velo-btn--primary" onClick={onOpenAiSettings}>
                前往下载模型
              </button>
            ) : null}
          </div>
        ) : noIndexedFolders ? (
          <div className="velo-ai-empty" data-testid="ai-empty-no-folders">
            <span className="velo-ai-empty__icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
              </svg>
            </span>
            <h3 className="velo-ai-empty__title">还没有配置 AI 索引目录</h3>
            <p className="velo-ai-empty__desc">
              添加饰品图库、合同文档或下载目录后即可建立本地多模态向量索引，所有数据 100% 留在本机。
            </p>
            {onOpenAiSettings ? (
              <button type="button" className="velo-btn velo-btn--primary" onClick={onOpenAiSettings}>
                配置索引目录
              </button>
            ) : null}
          </div>
        ) : !hasSearched && hits.length === 0 ? (
          <div className="velo-ai-empty">
            <span className="velo-ai-empty__icon" aria-hidden="true">
              <svg viewBox="0 0 24 24">
                <circle cx="11" cy="11" r="6.5" />
                <path d="M16 16l4.5 4.5" />
              </svg>
            </span>
            <h3 className="velo-ai-empty__title">试试语义描述、色卡或参考图</h3>
            <p className="velo-ai-empty__desc">
              直接点击上方主色色卡即可纯按颜色浏览素材，或输入自然语言查找图片、PDF 页码、文档与音视频片段。
            </p>
            <div className="velo-ai-examples">
              {QUICK_EXAMPLES.map((example) => (
                <button
                  key={example}
                  type="button"
                  className="velo-ai-pill"
                  onClick={() => {
                    setQuery(example);
                    triggerSearch({ query: example });
                  }}
                >
                  {example}
                </button>
              ))}
            </div>
          </div>
        ) : hits.length === 0 ? (
          <div className="velo-ai-empty">
            <h3 className="velo-ai-empty__title">{isSearching ? '正在检索中…' : '未找到匹配结果'}</h3>
            {!isSearching ? (
              <p className="velo-ai-empty__desc">
                可以尝试放宽主色色差 ΔE、切换文件模态筛选，或换用更简短的描述词。
              </p>
            ) : null}
          </div>
        ) : viewMode === 'grid' ? (
          <div className="velo-ai-grid" data-testid="ai-results-grid">
            {hits.map((hit) => {
              const locBadge = formatLocationBadge(hit);
              return (
                <article key={`${hit.path}-${hit.loc ?? 'root'}`} className="velo-ai-card">
                  <div
                    className="velo-ai-card__media"
                    onClick={() => void onOpenHit(hit)}
                    title="点击打开或跳转"
                  >
                    <HitThumbnail hit={hit} className="velo-ai-card__img" />
                    {hit.dominant_colors.length > 0 ? (
                      <div className="velo-ai-card__dots">
                        {hit.dominant_colors.slice(0, 5).map((c) => (
                          <span
                            key={`${hit.path}-${c.hex}`}
                            className="velo-ai-dot"
                            style={{ backgroundColor: c.hex }}
                            title={c.hex}
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="velo-ai-card__body">
                    <div
                      className="velo-ai-card__title"
                      title={hit.filename}
                      onClick={() => void onOpenHit(hit)}
                    >
                      {hit.filename}
                    </div>
                    <div className="velo-ai-card__path" title={hit.path}>
                      {hit.path}
                    </div>
                    <div className="velo-ai-card__badges">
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
                      {locBadge ? <span className="velo-ai-source-badge">{locBadge}</span> : null}
                    </div>
                    {hit.excerpt ? (
                      <p className="velo-ai-card__excerpt" title={hit.excerpt}>
                        {hit.excerpt}
                      </p>
                    ) : null}
                    <div className="velo-ai-card__actions">
                      <button
                        type="button"
                        className="velo-btn velo-btn--secondary velo-btn--xs"
                        onClick={() => handleFindSimilarHit(hit)}
                      >
                        找相似款
                      </button>
                      {hit.modality === 'image' && onCopyImage ? (
                        <button
                          type="button"
                          className="velo-btn velo-btn--ghost velo-btn--xs"
                          onClick={() => void onCopyImage(hit)}
                        >
                          复制图片
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="velo-btn velo-btn--ghost velo-btn--xs"
                        onClick={() => void onOpenHit(hit)}
                      >
                        打开/跳页
                      </button>
                      {onRevealInFinder ? (
                        <button
                          type="button"
                          className="velo-btn velo-btn--ghost velo-btn--xs"
                          onClick={() => void onRevealInFinder(hit)}
                        >
                          访达定位
                        </button>
                      ) : null}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="velo-ai-list" data-testid="ai-results-list">
            {hits.map((hit) => {
              const locBadge = formatLocationBadge(hit);
              return (
                <article key={`${hit.path}-${hit.loc ?? 'root'}`} className="velo-ai-list-item">
                  <div
                    className="velo-ai-list-item__thumb"
                    onClick={() => void onOpenHit(hit)}
                    title="点击打开或跳转"
                  >
                    <HitThumbnail hit={hit} className="velo-ai-card__img" />
                  </div>
                  <div className="velo-ai-list-item__content">
                    <div className="velo-ai-list-item__top">
                      <span
                        className="velo-ai-card__title"
                        title={hit.filename}
                        onClick={() => void onOpenHit(hit)}
                      >
                        {hit.filename}
                      </span>
                      {hit.dominant_colors.length > 0 ? (
                        <span className="velo-ai-list-item__dots">
                          {hit.dominant_colors.slice(0, 5).map((c) => (
                            <span
                              key={`${hit.path}-${c.hex}`}
                              className="velo-ai-dot"
                              style={{ backgroundColor: c.hex }}
                              title={c.hex}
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
                      {locBadge ? <span className="velo-ai-source-badge">{locBadge}</span> : null}
                    </div>
                    <div className="velo-ai-card__path" title={hit.path}>
                      {hit.path}
                    </div>
                    {hit.excerpt ? (
                      <div className="velo-ai-card__excerpt">{hit.excerpt}</div>
                    ) : null}
                  </div>
                  <div className="velo-ai-list-item__actions">
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      onClick={() => handleFindSimilarHit(hit)}
                    >
                      找相似款
                    </button>
                    {hit.modality === 'image' && onCopyImage ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--ghost velo-btn--xs"
                        onClick={() => void onCopyImage(hit)}
                      >
                        复制图片
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() => void onOpenHit(hit)}
                    >
                      打开/跳页
                    </button>
                    {onRevealInFinder ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--ghost velo-btn--xs"
                        onClick={() => void onRevealInFinder(hit)}
                      >
                        访达定位
                      </button>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export default AiSearchPanel;
