import React, { useEffect, useMemo, useState } from 'react';
import {
  AI_MODALITY_LABELS,
  type AiColorPreset,
  type AiIndexProgress,
  type AiModuleStatus,
  type FileModality,
} from '../types/ai';
import type {
  AiLibraryInsights,
  ColorCloudItem,
} from '../types/aiVisual';

export type AiLibraryOverviewProps = {
  insights: AiLibraryInsights | null;
  status: AiModuleStatus | null;
  indexProgress?: AiIndexProgress | null;
  selectedModalities: readonly FileModality[];
  selectedColorHex: string | null;
  selectedFolder: string | null;
  selectedTag?: string | null;
  starredOnly?: boolean;
  autoWatchEnabled?: boolean;
  isLoading?: boolean;
  isRetrying?: boolean;
  colorTolerance?: number;
  compact?: boolean;
  fallbackColorPresets?: readonly AiColorPreset[];
  onToggleModality: (modality: FileModality) => void;
  onSelectColor: (hex: string | null) => void;
  onToleranceChange?: (tolerance: number) => void;
  onSelectFolder: (folder: string | null) => void;
  onSelectTag?: (tag: string | null) => void;
  onToggleStarredOnly?: () => void;
  onPauseIndex?: () => Promise<void> | void;
  onResumeIndex?: () => Promise<void> | void;
  onRetryFailed?: () => Promise<void> | void;
  className?: string;
};

function basename(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function hexEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isLightColor(item: ColorCloudItem): boolean {
  if (Number.isFinite(item.l) && item.l > 0) {
    return item.l >= 80;
  }
  const clean = item.hex.replace('#', '');
  if (clean.length !== 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return false;
  return 0.299 * r + 0.587 * g + 0.114 * b > 205;
}

export function AiLibraryOverview({
  insights,
  status,
  indexProgress = null,
  selectedColorHex,
  selectedFolder,
  selectedTag = null,
  starredOnly = false,
  autoWatchEnabled = false,
  isLoading = false,
  isRetrying = false,
  colorTolerance = 24,
  compact = false,
  fallbackColorPresets,
  onSelectColor,
  onToleranceChange,
  onSelectFolder,
  onSelectTag,
  onToggleStarredOnly,
  onPauseIndex,
  onResumeIndex,
  onRetryFailed,
  className,
}: AiLibraryOverviewProps): React.JSX.Element {
  const [failuresOpen, setFailuresOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  // Automatically re-collapse when switching into compact contexts (e.g. search/clusters)
  useEffect(() => {
    if (compact) {
      setExpanded(false);
    }
  }, [compact]);

  const maxColorCount = useMemo(() => {
    const items = insights?.color_cloud ?? [];
    return items.reduce((max, item) => Math.max(max, item.count), 1);
  }, [insights]);

  const isIndexing = Boolean(indexProgress?.is_indexing ?? status?.is_indexing);
  const isPaused = Boolean(indexProgress?.is_paused ?? status?.is_paused);
  const processedCount =
    indexProgress?.is_indexing && indexProgress.total > 0
      ? indexProgress.processed
      : status?.stats.indexed_files ?? insights?.indexed_files ?? 0;
  const totalCount =
    indexProgress?.is_indexing && indexProgress.total > 0
      ? indexProgress.total
      : status?.stats.total_files ?? insights?.total_files ?? 0;
  const indexPercent =
    totalCount > 0 ? Math.min(100, Math.max(0, Math.round((processedCount / totalCount) * 100))) : 0;
  const currentFile = indexProgress?.current_file ?? status?.current_file ?? null;

  const failedCount = insights?.failed_files ?? status?.stats.failed_files ?? 0;
  const recentFailures = insights?.recent_failures ?? [];
  const indexedCount = insights?.indexed_files ?? status?.stats.indexed_files ?? 0;
  const vectorCount = insights?.vector_count ?? status?.stats.vector_count ?? 0;
  const topSubfolders = (insights?.subfolders ?? []).slice(0, 14);
  const colorCloud = insights?.color_cloud ?? [];
  const topTags = (insights?.top_tags ?? []).slice(0, 12);
  const starredCount = insights?.starred_count ?? 0;

  const hasFoldersOrTags =
    topSubfolders.length > 0 || topTags.length > 0 || Boolean(selectedTag);
  const isCollapsed = compact && !expanded;
  const showFoldersRow = hasFoldersOrTags && !isCollapsed;

  const rootClassName = [
    'velo-ai-overview',
    isCollapsed ? 'velo-ai-overview--compact' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section className={rootClassName} aria-label="AI 图库概览">
      {/* Single Slim Header Row: Stats + Color Cloud/Wheel + ΔE + Starred + Failures + Toggle */}
      <div className="velo-ai-overview__header-row">
        <div className="velo-ai-overview__metrics">
          <span className="velo-ai-overview__stat">
            <strong>{indexedCount.toLocaleString()}</strong>
            <span className="velo-ai-overview__stat-label">已索引</span>
          </span>
          <span className="velo-ai-overview__divider" aria-hidden="true">
            ·
          </span>
          <span className="velo-ai-overview__stat">
            <strong>{vectorCount.toLocaleString()}</strong>
            <span className="velo-ai-overview__stat-label">向量</span>
          </span>
          {autoWatchEnabled && (
            <span
              className="velo-ai-badge velo-ai-badge--ready"
              title="目录新增或修改文件后会自动静默增量同步"
            >
              <span className="velo-ai-badge__dot" aria-hidden="true" />
              自动同步
            </span>
          )}
          {isLoading && <span className="velo-ai-overview__loading">更新中…</span>}
        </div>

        {/* Unified Color Bar: Live Color Cloud OR Fallback Presets + Custom Color Wheel */}
        {colorCloud.length > 0 ? (
          <div className="velo-ai-color-cloud" role="group" aria-label="图库高频主色云">
            <span className="velo-ai-overview__row-label">主色</span>
            {colorCloud.map((item) => {
              const active = hexEqual(selectedColorHex, item.hex);
              const light = isLightColor(item);
              const ratio =
                maxColorCount > 1 ? Math.log1p(item.count) / Math.log1p(maxColorCount) : 0.6;
              const size = Math.round(16 + ratio * 8);
              return (
                <button
                  key={`${item.hex}-${item.label}`}
                  type="button"
                  className={[
                    'velo-ai-color-bubble',
                    active ? 'is-active' : '',
                    light ? 'is-light' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={{
                    width: `${size}px`,
                    height: `${size}px`,
                    backgroundColor: item.hex,
                  }}
                  title={`${item.label} · ${item.count} 项 (${item.hex.toUpperCase()})`}
                  aria-label={`按主色${item.label}筛选（${item.count} 项）`}
                  aria-pressed={active}
                  onClick={() => onSelectColor(active ? null : item.hex)}
                >
                  <span className="velo-ai-color-bubble__count">{item.count}</span>
                </button>
              );
            })}
            <label className="velo-ai-color-wheel-wrap" title="自定义主色">
              <input
                type="color"
                className="velo-ai-color-picker"
                aria-label="自定义主色"
                title="自定义主色"
                value={selectedColorHex ?? '#1A7F8E'}
                onChange={(e) => onSelectColor(e.target.value.toUpperCase())}
              />
            </label>
          </div>
        ) : fallbackColorPresets && fallbackColorPresets.length > 0 ? (
          <div className="velo-ai-swatches" role="group" aria-label="主色色卡筛选">
            <span className="velo-ai-overview__row-label">主色</span>
            {fallbackColorPresets.map((preset) => {
              const isSelected = hexEqual(selectedColorHex, preset.hex);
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
                  onClick={() => onSelectColor(isSelected ? null : preset.hex)}
                />
              );
            })}
            <label className="velo-ai-color-wheel-wrap" title="自定义主色">
              <input
                type="color"
                className="velo-ai-color-picker"
                aria-label="自定义主色"
                title="自定义主色"
                value={selectedColorHex ?? '#1A7F8E'}
                onChange={(e) => onSelectColor(e.target.value.toUpperCase())}
              />
            </label>
          </div>
        ) : (
          <label className="velo-ai-color-wheel-wrap" title="自定义主色">
            <input
              type="color"
              className="velo-ai-color-picker"
              aria-label="自定义主色"
              title="自定义主色"
              value={selectedColorHex ?? '#1A7F8E'}
              onChange={(e) => onSelectColor(e.target.value.toUpperCase())}
            />
          </label>
        )}

        {selectedColorHex && onToleranceChange ? (
          <label className="velo-ai-tolerance">
            <span>ΔE {colorTolerance}</span>
            <input
              type="range"
              min={8}
              max={60}
              step={2}
              aria-label="色差容差"
              value={colorTolerance}
              onChange={(e) => onToleranceChange(Number(e.target.value))}
            />
          </label>
        ) : null}

        {selectedColorHex ? (
          <button
            type="button"
            className="velo-ai-pill velo-ai-overview__compact-btn"
            onClick={() => onSelectColor(null)}
          >
            清除颜色
          </button>
        ) : null}

        {/* Starred Collection Pill */}
        {onToggleStarredOnly && (starredCount > 0 || starredOnly) ? (
          <button
            type="button"
            className={`velo-ai-pill velo-ai-star-pill velo-ai-overview__compact-btn${
              starredOnly ? ' is-active' : ''
            }`}
            aria-pressed={starredOnly}
            onClick={onToggleStarredOnly}
          >
            ★ 收藏{starredCount > 0 ? ` ${starredCount}` : ''}
          </button>
        ) : null}

        {/* Inline Live Indexing Progress */}
        {isIndexing && (
          <div className="velo-ai-overview__indexing" role="status" aria-live="polite">
            <div className="velo-ai-overview__indexing-info">
              <span className="velo-ai-overview__indexing-dot" aria-hidden="true" />
              <span className="velo-ai-overview__indexing-text">
                {isPaused ? '已暂停' : '正在索引'} {processedCount}/{totalCount} ({indexPercent}%)
              </span>
              {currentFile && (
                <span className="velo-ai-overview__indexing-file" title={currentFile}>
                  {basename(currentFile)}
                </span>
              )}
            </div>
            <div className="velo-ai-progress-track velo-ai-overview__progress-track">
              <div className="velo-ai-progress-fill" style={{ width: `${indexPercent}%` }} />
            </div>
            {isPaused
              ? onResumeIndex && (
                  <button
                    type="button"
                    className="velo-ai-pill velo-ai-overview__compact-btn"
                    onClick={() => void onResumeIndex()}
                  >
                    继续
                  </button>
                )
              : onPauseIndex && (
                  <button
                    type="button"
                    className="velo-ai-pill velo-ai-overview__compact-btn"
                    onClick={() => void onPauseIndex()}
                  >
                    暂停
                  </button>
                )}
          </div>
        )}

        {/* Failed Files Warning Pill */}
        {failedCount > 0 && (
          <div className="velo-ai-overview__failure-wrap">
            <button
              type="button"
              className="velo-ai-badge velo-ai-badge--warn velo-ai-overview__failure-pill"
              onClick={() => setFailuresOpen((prev) => !prev)}
              aria-expanded={failuresOpen}
              title="查看失败文件详情并重试"
            >
              <span className="velo-ai-badge__dot" aria-hidden="true" />
              <span>{failedCount} 项失败</span>
              <svg
                viewBox="0 0 16 16"
                width="11"
                height="11"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                style={{
                  transform: failuresOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: 'transform 140ms ease',
                }}
              >
                <path d="M4 6l4 4 4-4" />
              </svg>
            </button>
          </div>
        )}

        {/* Compact Collapse/Expand Toggle for Folders & Tags Row */}
        {hasFoldersOrTags && compact ? (
          <button
            type="button"
            className="velo-ai-overview__toggle-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? '收起筛选 ▴' : '目录与标签 ▾'}
          </button>
        ) : null}
      </div>

      {/* Collapsible Recent Failures Drawer */}
      {failedCount > 0 && failuresOpen && (
        <div className="velo-ai-overview__failures-panel" role="region" aria-label="失败文件列表">
          <div className="velo-ai-overview__failures-header">
            <span className="velo-ai-overview__failures-title">
              最近索引失败 ({recentFailures.length}/{failedCount})
            </span>
            <div className="velo-ai-overview__failures-actions">
              {onRetryFailed && (
                <button
                  type="button"
                  className="velo-ai-pill is-active"
                  disabled={isRetrying}
                  onClick={() => void onRetryFailed()}
                >
                  {isRetrying ? '正在重试…' : '重试失败项'}
                </button>
              )}
              <button
                type="button"
                className="velo-ai-clear-btn"
                onClick={() => setFailuresOpen(false)}
                aria-label="收起失败列表"
              >
                ×
              </button>
            </div>
          </div>
          {recentFailures.length > 0 ? (
            <ul className="velo-ai-overview__failures-list">
              {recentFailures.slice(0, 8).map((item) => (
                <li key={item.path} className="velo-ai-overview__failure-item">
                  <span className="velo-ai-overview__failure-name" title={item.path}>
                    {item.filename}
                  </span>
                  <span className="velo-ai-source-badge">
                    {AI_MODALITY_LABELS[item.modality]}
                  </span>
                  <span className="velo-ai-overview__failure-error" title={item.error}>
                    {item.error}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="velo-ai-overview__failures-empty">
              暂无具体错误详情，可点击「重试失败项」重新加入索引队列。
            </div>
          )}
        </div>
      )}

      {/* Row 2: Single-Line Horizontal-Scroll Folder & Tag Strip */}
      {showFoldersRow && (
        <div
          className="velo-ai-overview__folders-scroll"
          role="group"
          aria-label="目录与标签快速筛选"
        >
          {topSubfolders.length > 0 && (
            <>
              <button
                type="button"
                className={`velo-ai-pill${selectedFolder === null ? ' is-active' : ''}`}
                aria-pressed={selectedFolder === null}
                onClick={() => onSelectFolder(null)}
              >
                全部目录
              </button>
              {topSubfolders.map((folder) => {
                const active = selectedFolder === folder.path;
                return (
                  <button
                    key={folder.path}
                    type="button"
                    className={`velo-ai-pill velo-ai-folder-pill${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    title={folder.path}
                    onClick={() => onSelectFolder(active ? null : folder.path)}
                  >
                    <span className="velo-ai-folder-pill__name">{folder.name}</span>
                    <span className="velo-ai-folder-pill__count">{folder.count}</span>
                  </button>
                );
              })}
            </>
          )}

          {topSubfolders.length > 0 && topTags.length > 0 && (
            <span className="velo-ai-overview__divider" aria-hidden="true">
              |
            </span>
          )}

          {topTags.map((item) => {
            const active =
              selectedTag !== null &&
              selectedTag.toLowerCase() === item.tag.toLowerCase();
            return (
              <button
                key={item.tag}
                type="button"
                className={`velo-ai-pill velo-ai-folder-pill${active ? ' is-active' : ''}`}
                aria-pressed={active}
                onClick={() => onSelectTag?.(active ? null : item.tag)}
              >
                <span>#{item.tag}</span>
                <span className="velo-ai-folder-pill__count">{item.count}</span>
              </button>
            );
          })}

          {selectedTag && onSelectTag && (
            <button
              type="button"
              className="velo-ai-pill velo-ai-overview__compact-btn"
              onClick={() => onSelectTag(null)}
            >
              清除标签
            </button>
          )}
        </div>
      )}
    </section>
  );
}
