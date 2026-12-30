import React, { useEffect, useMemo } from 'react';
import { AI_MODALITY_LABELS, type AiSearchHit } from '../types/ai';
import { useAiThumbnails } from '../hooks/useAiThumbnails';
import { formatBytes } from '../utils/veloQueryFilters';
import { sanitizeDisplayExcerpt } from '../utils/aiHighlight';

export type AiCompareModalProps = {
  items: readonly AiSearchHit[];
  onClose: () => void;
  onRemoveItem?: (path: string) => void;
  onOpenHit: (hit: AiSearchHit) => Promise<void> | void;
  onCopyImage?: (hit: AiSearchHit) => Promise<void> | void;
  onFindSimilar?: (hit: AiSearchHit) => Promise<void> | void;
  onSelectColor?: (hex: string) => void;
  onToggleStar?: (hit: AiSearchHit) => void;
};

export function AiCompareModal({
  items,
  onClose,
  onRemoveItem,
  onOpenHit,
  onCopyImage,
  onFindSimilar,
  onSelectColor,
  onToggleStar,
}: AiCompareModalProps): React.JSX.Element | null {
  const compareItems = useMemo(() => items.slice(0, 4), [items]);
  const paths = useMemo(() => compareItems.map((it) => it.path), [compareItems]);
  const thumbnails = useAiThumbnails(paths, 320);

  useEffect(() => {
    if (compareItems.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [compareItems.length, onClose]);

  if (compareItems.length === 0) return null;

  return (
    <div
      className="velo-ai-compare-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="并排对比看图"
      data-testid="ai-compare-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="velo-ai-compare-modal">
        <header className="velo-ai-compare-modal__head">
          <div>
            <h3 className="velo-ai-compare-modal__title">
              并排视觉对比 ({compareItems.length} 项)
            </h3>
            <p className="velo-ai-compare-modal__sub">
              直接对比细节、主色分布、尺寸与标签，点击任意主色块可立刻搜同色系，按 Esc 关闭
            </p>
          </div>
          <button
            type="button"
            className="velo-btn velo-btn--secondary velo-btn--xs"
            onClick={onClose}
          >
            关闭 (Esc)
          </button>
        </header>

        <div
          className={`velo-ai-compare-grid velo-ai-compare-grid--cols-${Math.min(
            compareItems.length,
            4,
          )}`}
        >
          {compareItems.map((hit) => {
            const thumb = thumbnails[hit.path];
            const confidence =
              hit.cosine != null && Number.isFinite(hit.cosine)
                ? Math.round(Math.min(1, Math.max(0, hit.cosine)) * 100)
                : null;
            const totalRatio = hit.dominant_colors.reduce(
              (acc, c) => acc + (c.ratio > 0 ? c.ratio : 0),
              0,
            );

            return (
              <article key={hit.path} className="velo-ai-compare-col">
                <div className="velo-ai-compare-col__media">
                  {thumb ? (
                    <img
                      src={thumb}
                      alt={hit.filename}
                      className="velo-ai-compare-col__img"
                      draggable={false}
                    />
                  ) : (
                    <div className="velo-ai-card__placeholder">
                      <span>{AI_MODALITY_LABELS[hit.modality]}</span>
                    </div>
                  )}
                  {onToggleStar ? (
                    <button
                      type="button"
                      className={`velo-ai-gcard__star-btn${hit.starred ? ' is-starred' : ''}`}
                      style={{ left: 8, right: 'auto' }}
                      aria-label={
                        hit.starred ? `取消收藏 ${hit.filename}` : `收藏 ${hit.filename}`
                      }
                      aria-pressed={Boolean(hit.starred)}
                      title={hit.starred ? '已收藏（点击取消）' : '加入收藏'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleStar(hit);
                      }}
                    >
                      {hit.starred ? '★' : '☆'}
                    </button>
                  ) : null}
                  {onRemoveItem && compareItems.length > 2 ? (
                    <button
                      type="button"
                      className="velo-ai-compare-col__remove"
                      aria-label={`移出对比 ${hit.filename}`}
                      onClick={() => onRemoveItem(hit.path)}
                    >
                      ×
                    </button>
                  ) : null}
                  {confidence != null ? (
                    <span className="velo-ai-compare-col__score">{confidence}%</span>
                  ) : null}
                </div>

                <div className="velo-ai-compare-col__meta">
                  <div className="velo-ai-compare-col__name" title={hit.filename}>
                    {hit.starred ? '★ ' : ''}
                    {hit.filename}
                  </div>
                  <div className="velo-ai-compare-col__specs">
                    <span>{AI_MODALITY_LABELS[hit.modality]}</span>
                    {hit.width && hit.height ? (
                      <span>
                        {hit.width}×{hit.height}
                      </span>
                    ) : null}
                    <span>{formatBytes(hit.size_bytes)}</span>
                  </div>

                  {hit.dominant_colors.length > 0 ? (
                    <div className="velo-ai-color-ribbon velo-ai-compare-col__ribbon">
                      {hit.dominant_colors.slice(0, 5).map((c, idx) => (
                        <button
                          key={`${hit.path}-${c.hex}-${idx}`}
                          type="button"
                          className="velo-ai-color-ribbon__seg"
                          style={{
                            flexGrow: totalRatio > 0 && c.ratio > 0 ? c.ratio : 1,
                            backgroundColor: c.hex,
                          }}
                          title={`按主色 ${c.hex.toUpperCase()} 筛选`}
                          onClick={() => {
                            onSelectColor?.(c.hex);
                            onClose();
                          }}
                        />
                      ))}
                    </div>
                  ) : null}

                  {hit.tags && hit.tags.length > 0 ? (
                    <div className="velo-ai-compare-col__tags">
                      {hit.tags.map((tag) => (
                        <span key={tag} className="velo-ai-tag-chip">
                          #{tag}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {hit.note ? (
                    <p className="velo-ai-compare-col__note">{hit.note}</p>
                  ) : sanitizeDisplayExcerpt(hit.excerpt) ? (
                    <p className="velo-ai-compare-col__note">
                      {sanitizeDisplayExcerpt(hit.excerpt)}
                    </p>
                  ) : null}
                </div>

                <div className="velo-ai-compare-col__actions">
                  {hit.modality === 'image' && onCopyImage ? (
                    <button
                      type="button"
                      className="velo-btn velo-btn--primary velo-btn--xs"
                      onClick={() => void onCopyImage(hit)}
                    >
                      复制图片
                    </button>
                  ) : null}
                  {onFindSimilar ? (
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      onClick={() => {
                        void onFindSimilar(hit);
                        onClose();
                      }}
                    >
                      找相似款
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="velo-btn velo-btn--ghost velo-btn--xs"
                    onClick={() => void onOpenHit(hit)}
                  >
                    打开原图
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default AiCompareModal;
