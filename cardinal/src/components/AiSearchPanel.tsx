import React, { useRef, useState } from 'react';
import {
  AI_COLOR_PRESETS,
  AI_DEFAULT_COLOR_TOLERANCE,
  AI_DEFAULT_SEARCH_LIMIT,
  createEmptyAiSearchRequest,
  type AiConfig,
  type AiModuleStatus,
  type AiSearchHit,
  type AiSearchRequest,
  type AiSearchResponse,
  type FileModality,
} from '../types/ai';
import { basenameOf, formatLocationBadge, formatMatchSource } from '../utils/aiFormatters';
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

/**
 * Legacy compatibility facade retained for `AiModule.test.tsx`.
 * Production UI uses `AiWorkbenchShell`.
 */
export function AiSearchPanel({
  config,
  status,
  searchResponse,
  isSearching,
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
  const [query, setQuery] = useState(initialQuery);
  const [modalities, setModalities] = useState<FileModality[]>([]);
  const [colorHex, setColorHex] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>(initialViewMode);
  const [similarPath, setSimilarPath] = useState<string | null>(initialSimilarPath);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const runSearch = (overrides: Partial<AiSearchRequest> = {}): void => {
    const nextColor = overrides.color_hex !== undefined ? overrides.color_hex : colorHex;
    const nextMods = overrides.modalities !== undefined ? overrides.modalities : modalities;
    const req = createEmptyAiSearchRequest({
      query: (overrides.query ?? query).trim(),
      modalities: nextMods,
      color_hex: nextColor,
      color_tolerance: nextColor ? AI_DEFAULT_COLOR_TOLERANCE : null,
      similar_to_path: overrides.similar_to_path ?? similarPath,
      mrl_dim: config.mrl_dim,
      limit: AI_DEFAULT_SEARCH_LIMIT,
      ...overrides,
    });
    if (req.query || req.color_hex || req.similar_to_path) {
      void onSearch(req);
    }
  };

  const toggleModality = (id: FileModality | 'all'): void => {
    const next =
      id === 'all'
        ? []
        : modalities.includes(id)
          ? modalities.filter((m) => m !== id)
          : [...modalities, id];
    setModalities(next);
    if (query.trim() || colorHex || similarPath) runSearch({ modalities: next });
  };

  const selectColor = (hex: string): void => {
    const next = colorHex?.toLowerCase() === hex.toLowerCase() ? null : hex;
    setColorHex(next);
    if (next || query.trim() || similarPath) runSearch({ color_hex: next });
  };

  const hits = searchResponse?.hits ?? [];
  const notEnabled = !config.enabled;
  const modelMissing = config.enabled && status !== null && !status.text_model_ready;

  return (
    <div className={`velo-ai-panel ${className}`.trim()} data-testid="ai-search-panel">
      <div className="velo-ai-panel__toolbar">
        <input
          type="text"
          aria-label="AI 多模态语义搜索"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') runSearch({ query });
          }}
        />
        <div role="group" aria-label="文件模态筛选">
          {MODALITY_FILTER_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={
                item.id === 'all' ? modalities.length === 0 : modalities.includes(item.id)
              }
              onClick={() => toggleModality(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div role="group" aria-label="结果视图切换">
          <button type="button" onClick={() => setViewMode('grid')}>
            网格
          </button>
          <button type="button" onClick={() => setViewMode('list')}>
            列表
          </button>
        </div>
        <div aria-label="主色色卡筛选">
          {AI_COLOR_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              aria-label={`${preset.label} ${preset.hex}`}
              onClick={() => selectColor(preset.hex)}
            />
          ))}
        </div>
        {similarPath ? (
          <span data-testid="ai-active-ref-chip">{basenameOf(similarPath)}</span>
        ) : null}
        <button
          type="button"
          onClick={() => {
            setSimilarPath(null);
            void onSearchClipboardImage({ colorHex, limit: AI_DEFAULT_SEARCH_LIMIT });
          }}
        >
          粘贴剪贴板图片
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          aria-label="上传参考图片文件"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file?.type.startsWith('image/')) {
              void onSearchByImageFile(file, {
                colorHex,
                colorTolerance: colorHex ? AI_DEFAULT_COLOR_TOLERANCE : null,
                modalities: modalities.length > 0 ? modalities : ['image'],
                limit: AI_DEFAULT_SEARCH_LIMIT,
              });
            }
            e.target.value = '';
          }}
        />
      </div>

      {notEnabled ? (
        <div data-testid="ai-empty-disabled">
          {onOpenAiSettings ? (
            <button type="button" onClick={onOpenAiSettings}>
              前往 AI 设置开启
            </button>
          ) : null}
        </div>
      ) : modelMissing ? (
        <div data-testid="ai-empty-model-missing">
          {onOpenAiSettings ? (
            <button type="button" onClick={onOpenAiSettings}>
              前往下载模型
            </button>
          ) : null}
        </div>
      ) : hits.length === 0 ? (
        <div>{isSearching ? '正在检索中…' : '未找到匹配结果'}</div>
      ) : (
        <div data-testid={viewMode === 'grid' ? 'ai-results-grid' : 'ai-results-list'}>
          {hits.map((hit) => {
            const locBadge = formatLocationBadge(hit);
            return (
              <article key={`${hit.path}-${hit.loc ?? 'root'}`}>
                <span>{hit.filename}</span>
                {hit.match_sources.map((src) => (
                  <span key={src}>{formatMatchSource(src, hit.modality)}</span>
                ))}
                {locBadge ? <span>{locBadge}</span> : null}
                <button
                  type="button"
                  onClick={() => {
                    setSimilarPath(hit.path);
                    void onFindSimilar(hit.path, { colorHex, limit: AI_DEFAULT_SEARCH_LIMIT });
                  }}
                >
                  找相似款
                </button>
                {hit.modality === 'image' && onCopyImage ? (
                  <button type="button" onClick={() => void onCopyImage(hit)}>
                    复制图片
                  </button>
                ) : null}
                <button type="button" onClick={() => void onOpenHit(hit)}>
                  打开/跳页
                </button>
                {onRevealInFinder ? (
                  <button type="button" onClick={() => void onRevealInFinder(hit)}>
                    访达定位
                  </button>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default AiSearchPanel;
