import React, { useMemo, useState } from 'react';
import {
  AI_MODALITY_LABELS,
  type AiIndexProgress,
  type AiModuleStatus,
  type FileModality,
} from '../types/ai';
import {
  AI_MODALITY_COLORS,
  AI_MODALITY_DISPLAY_ORDER,
  type AiLibraryInsights,
  type ColorCloudItem,
  type ModalityCount,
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
  onToggleModality: (modality: FileModality) => void;
  onSelectColor: (hex: string | null) => void;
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

function formatModalityPercent(count: number, total: number): string {
  if (total <= 0) return '0%';
  const pct = (count / total) * 100;
  if (pct < 1 && pct > 0) return '<1%';
  return `${Math.round(pct)}%`;
}

export function AiLibraryOverview({
  insights,
  status,
  indexProgress = null,
  selectedModalities,
  selectedColorHex,
  selectedFolder,
  selectedTag = null,
  starredOnly = false,
  autoWatchEnabled = false,
  isLoading = false,
  isRetrying = false,
  onToggleModality,
  onSelectColor,
  onSelectFolder,
  onSelectTag,
  onToggleStarredOnly,
  onPauseIndex,
  onResumeIndex,
  onRetryFailed,
  className,
}: AiLibraryOverviewProps): React.JSX.Element {
  const [failuresOpen, setFailuresOpen] = useState(false);

  const orderedModalities = useMemo<ModalityCount[]>(() => {
    const counts = insights?.modality_counts ?? [];
    const lookup = new Map<FileModality, number>();
    for (const item of counts) {
      if (item.count > 0) {
        lookup.set(item.modality, (lookup.get(item.modality) ?? 0) + item.count);
      }
    }
    return AI_MODALITY_DISPLAY_ORDER.filter((m) => (lookup.get(m) ?? 0) > 0).map((modality) => ({
      modality,
      count: lookup.get(modality) ?? 0,
    }));
  }, [insights]);

  const totalByModality = useMemo(
    () => orderedModalities.reduce((sum, item) => sum + item.count, 0),
    [orderedModalities],
  );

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
  const topSubfolders = (insights?.subfolders ?? []).slice(0, 10);
  const colorCloud = insights?.color_cloud ?? [];
  const topTags = (insights?.top_tags ?? []).slice(0, 12);
  const starredCount = insights?.starred_count ?? 0;

  const rootClassName = ['velo-ai-overview', className].filter(Boolean).join(' ');

  return (
    <section className={rootClassName} aria-label="AI 图库概览">
      {/* Row 1: Stacked Modality Bar + Summary Metrics + Inline Indexing / Failures */}
      <div className="velo-ai-overview__top">
        <div className="velo-ai-overview__metrics">
          <span className="velo-ai-overview__stat">
            <strong>{indexedCount.toLocaleString()}</strong>
            <span className="velo-ai-overview__stat-label">已索引</span>
          </span>
          <span className="velo-ai-overview__divider" aria-hidden="true" />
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
              <div
                className="velo-ai-progress-fill"
                style={{ width: `${indexPercent}%` }}
              />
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

      {/* Row 2: Proportional Modality Stacked Bar */}
      {orderedModalities.length > 0 && (
        <div className="velo-ai-overview__modality-section">
          <div className="velo-ai-modality-bar" role="group" aria-label="文件类型分布">
            {orderedModalities.map((item) => {
              const isSelected = selectedModalities.includes(item.modality);
              const hasFilter = selectedModalities.length > 0;
              const pct = totalByModality > 0 ? (item.count / totalByModality) * 100 : 0;
              return (
                <button
                  key={item.modality}
                  type="button"
                  className={[
                    'velo-ai-modality-bar__segment',
                    isSelected ? 'is-active' : '',
                    hasFilter && !isSelected ? 'is-dimmed' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={{
                    flexGrow: item.count,
                    flexBasis: `${Math.max(pct, 3)}%`,
                    backgroundColor: AI_MODALITY_COLORS[item.modality],
                  }}
                  title={`${AI_MODALITY_LABELS[item.modality]}：${item.count} 项 (${formatModalityPercent(item.count, totalByModality)})，点击筛选`}
                  aria-label={`筛选${AI_MODALITY_LABELS[item.modality]}（${item.count} 项）`}
                  aria-pressed={isSelected}
                  onClick={() => onToggleModality(item.modality)}
                />
              );
            })}
          </div>
          <div className="velo-ai-modality-legend">
            {orderedModalities.map((item) => {
              const isSelected = selectedModalities.includes(item.modality);
              return (
                <button
                  key={item.modality}
                  type="button"
                  className={`velo-ai-modality-chip${isSelected ? ' is-active' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => onToggleModality(item.modality)}
                >
                  <span
                    className="velo-ai-modality-chip__dot"
                    style={{ backgroundColor: AI_MODALITY_COLORS[item.modality] }}
                    aria-hidden="true"
                  />
                  <span>{AI_MODALITY_LABELS[item.modality]}</span>
                  <span className="velo-ai-modality-chip__count">{item.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Row 3: Real Library Color Cloud */}
      {colorCloud.length > 0 && (
        <div className="velo-ai-overview__row" role="group" aria-label="图库高频主色云">
          <span className="velo-ai-overview__row-label">图库主色</span>
          <div className="velo-ai-color-cloud">
            {colorCloud.map((item) => {
              const active = hexEqual(selectedColorHex, item.hex);
              const light = isLightColor(item);
              const ratio = maxColorCount > 1 ? Math.log1p(item.count) / Math.log1p(maxColorCount) : 0.6;
              const size = Math.round(18 + ratio * 12);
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
            {selectedColorHex && (
              <button
                type="button"
                className="velo-ai-pill velo-ai-overview__compact-btn"
                onClick={() => onSelectColor(null)}
              >
                清除颜色
              </button>
            )}
          </div>
        </div>
      )}

      {/* Row 4: Subfolder Quick Scope Pills */}
      {topSubfolders.length > 0 && (
        <div className="velo-ai-overview__row" role="group" aria-label="目录快速筛选">
          <span className="velo-ai-overview__row-label">目录</span>
          <div className="velo-ai-pills velo-ai-overview__folders">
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
          </div>
        </div>
      )}
      {/* Row 5: Starred Collection & Custom Tags */}
      {(starredCount > 0 || topTags.length > 0 || starredOnly || selectedTag) && (
        <div className="velo-ai-overview__row" role="group" aria-label="收藏与标签筛选">
          <span className="velo-ai-overview__row-label">标签收藏</span>
          <div className="velo-ai-pills velo-ai-overview__folders">
            {onToggleStarredOnly && (
              <button
                type="button"
                className={`velo-ai-pill velo-ai-star-pill${starredOnly ? ' is-active' : ''}`}
                aria-pressed={starredOnly}
                onClick={onToggleStarredOnly}
              >
                ★ 收藏{starredCount > 0 ? ` (${starredCount})` : ''}
              </button>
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
        </div>
      )}
    </section>
  );
}
