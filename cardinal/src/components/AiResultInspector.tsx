import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AI_MODALITY_LABELS,
  type AiSearchHit,
  type FileModality,
  type MatchSource,
} from '../types/ai';
import { AI_MODALITY_COLORS } from '../types/aiVisual';
import { useAiSingleThumbnail } from '../hooks/useAiThumbnails';
import { formatBytes } from '../utils/veloQueryFilters';

export type AiResultInspectorProps = {
  hit: AiSearchHit | null;
  selectedColorHex?: string | null;
  onClose: () => void;
  onSelectColor: (hex: string) => void;
  onFindSimilar: (hit: AiSearchHit) => Promise<void> | void;
  onCopyImage?: (hit: AiSearchHit) => Promise<void> | void;
  onOpenHit: (hit: AiSearchHit) => Promise<void> | void;
  onQuickLook?: (hit: AiSearchHit) => Promise<void> | void;
  onRevealInFinder?: (hit: AiSearchHit) => Promise<void> | void;
  className?: string;
};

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

function formatLocationLabel(hit: AiSearchHit): string | null {
  if (hit.loc == null || !Number.isFinite(hit.loc)) return null;
  if (hit.modality === 'pdf') {
    const start = Math.max(1, Math.round(hit.loc));
    const end = hit.loc_end != null && hit.loc_end > hit.loc ? Math.round(hit.loc_end) : null;
    return end ? `第 ${start}–${end} 页` : `第 ${start} 页`;
  }
  if (hit.modality === 'audio' || hit.modality === 'video') {
    const start = formatTimestamp(hit.loc);
    const end =
      hit.loc_end != null && hit.loc_end > hit.loc ? formatTimestamp(hit.loc_end) : null;
    return end ? `${start}–${end}` : start;
  }
  if (hit.modality === 'code') {
    const start = Math.max(1, Math.round(hit.loc));
    const end = hit.loc_end != null && hit.loc_end > hit.loc ? Math.round(hit.loc_end) : null;
    return end ? `L${start}–L${end}` : `L${start}`;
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

function formatDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  // Support both unix seconds and milliseconds transparently.
  const ms = ts > 1_000_000_000_000 ? ts : ts * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`;
}

function computeConfidence(hit: AiSearchHit): number | null {
  if (hit.cosine != null && Number.isFinite(hit.cosine)) {
    return Math.round(Math.min(1, Math.max(0, hit.cosine)) * 100);
  }
  if (Number.isFinite(hit.score) && hit.score > 0) {
    const normalized = hit.score <= 1 ? hit.score : Math.min(1, hit.score / 100);
    return Math.round(normalized * 100);
  }
  return null;
}

function hexEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function getFileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1) return 'FILE';
  return filename.slice(dot + 1, dot + 6).toUpperCase();
}

export function AiResultInspector({
  hit,
  selectedColorHex = null,
  onClose,
  onSelectColor,
  onFindSimilar,
  onCopyImage,
  onOpenHit,
  onQuickLook,
  onRevealInFinder,
  className,
}: AiResultInspectorProps): React.JSX.Element | null {
  const thumbUrl = useAiSingleThumbnail(hit?.path ?? null, 512);
  const [copiedExcerpt, setCopiedExcerpt] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);

  useEffect(() => {
    setCopiedExcerpt(false);
    setCopiedPath(false);
  }, [hit?.path]);

  const confidence = useMemo(() => (hit ? computeConfidence(hit) : null), [hit]);
  const locationLabel = useMemo(() => (hit ? formatLocationLabel(hit) : null), [hit]);

  const handleCopyText = useCallback(async (text: string, target: 'excerpt' | 'path') => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      if (target === 'excerpt') {
        setCopiedExcerpt(true);
        window.setTimeout(() => setCopiedExcerpt(false), 1600);
      } else {
        setCopiedPath(true);
        window.setTimeout(() => setCopiedPath(false), 1600);
      }
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }, []);

  if (!hit) return null;

  const totalColorRatio = hit.dominant_colors.reduce(
    (sum, c) => sum + (Number.isFinite(c.ratio) && c.ratio > 0 ? c.ratio : 0),
    0,
  );
  const openLabel = locationLabel ? `打开 · ${locationLabel}` : '打开文件';
  const rootClassName = ['velo-ai-inspector', className].filter(Boolean).join(' ');

  return (
    <aside className={rootClassName} aria-label="结果详情检查器">
      {/* Header */}
      <header className="velo-ai-inspector__header">
        <div className="velo-ai-inspector__title-wrap">
          <span
            className="velo-ai-inspector__modality-dot"
            style={{ backgroundColor: AI_MODALITY_COLORS[hit.modality] }}
            aria-hidden="true"
          />
          <h3 className="velo-ai-inspector__title" title={hit.filename}>
            {hit.filename}
          </h3>
        </div>
        <button
          type="button"
          className="velo-ai-clear-btn velo-ai-inspector__close"
          onClick={onClose}
          aria-label="关闭检查器"
          title="关闭检查器 (Esc)"
        >
          ×
        </button>
      </header>

      <div className="velo-ai-inspector__scroll">
        {/* High-res Thumbnail Preview */}
        <div
          className="velo-ai-inspector__preview"
          onDoubleClick={() => void onOpenHit(hit)}
          title="双击打开文件"
        >
          {thumbUrl ? (
            <img
              src={thumbUrl}
              alt={hit.filename}
              className="velo-ai-inspector__img"
              draggable={false}
            />
          ) : (
            <div className="velo-ai-inspector__placeholder">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2.5" />
                <circle cx="8.5" cy="9.5" r="1.5" />
                <path d="M21 15l-4.5-4.5L6 20" />
              </svg>
              <span>{getFileExtension(hit.filename)}</span>
            </div>
          )}
          <div className="velo-ai-inspector__preview-badges">
            <span className="velo-ai-inspector__meta-pill">
              {AI_MODALITY_LABELS[hit.modality]}
            </span>
            {hit.width && hit.height && (
              <span className="velo-ai-inspector__meta-pill">
                {hit.width} × {hit.height}
              </span>
            )}
            <span className="velo-ai-inspector__meta-pill">
              {formatBytes(hit.size_bytes)}
            </span>
            <span className="velo-ai-inspector__meta-pill">
              {formatDate(hit.modified_ts)}
            </span>
          </div>
        </div>

        {/* Visual Match Explainability Card */}
        <section className="velo-ai-inspector__card" aria-label="匹配依据">
          <div className="velo-ai-inspector__card-head">
            <span className="velo-ai-inspector__card-title">匹配依据</span>
            <div className="velo-ai-inspector__score-badges">
              {confidence != null && (
                <span className="velo-ai-badge velo-ai-badge--accent">
                  相关度 {confidence}%
                </span>
              )}
              {hit.z_score != null && Number.isFinite(hit.z_score) && (
                <span className="velo-ai-badge velo-ai-badge--muted">
                  z={hit.z_score >= 0 ? `+${hit.z_score.toFixed(1)}` : hit.z_score.toFixed(1)}σ
                </span>
              )}
            </div>
          </div>

          {confidence != null && (
            <div className="velo-ai-progress-track velo-ai-inspector__confidence-track">
              <div
                className="velo-ai-progress-fill"
                style={{ width: `${confidence}%` }}
              />
            </div>
          )}

          <div className="velo-ai-inspector__chips">
            {hit.match_sources.length > 0 ? (
              hit.match_sources.map((source) => (
                <span
                  key={source}
                  className={[
                    'velo-ai-source-badge',
                    source === 'semantic' || source === 'visual_similar'
                      ? 'velo-ai-source-badge--semantic'
                      : '',
                    source === 'color' ? 'velo-ai-source-badge--color' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {formatMatchSource(source, hit.modality)}
                </span>
              ))
            ) : (
              <span className="velo-ai-source-badge">图库浏览</span>
            )}
            {locationLabel && (
              <button
                type="button"
                className="velo-ai-pill velo-ai-inspector__loc-chip"
                onClick={() => void onOpenHit(hit)}
              >
                {locationLabel}
              </button>
            )}
          </div>
        </section>

        {/* Interactive Dominant Color Palette Ribbon */}
        {hit.dominant_colors.length > 0 && (
          <section className="velo-ai-inspector__card" aria-label="提取主色">
            <div className="velo-ai-inspector__card-head">
              <span className="velo-ai-inspector__card-title">主色分布</span>
              <span className="velo-ai-inspector__hint">点击色块搜同色系</span>
            </div>

            <div className="velo-ai-color-ribbon" role="group" aria-label="主色比例条">
              {hit.dominant_colors.map((color, idx) => {
                const grow =
                  totalColorRatio > 0 && Number.isFinite(color.ratio) && color.ratio > 0
                    ? color.ratio
                    : 1;
                const active = hexEqual(selectedColorHex, color.hex);
                return (
                  <button
                    key={`${color.hex}-${idx}`}
                    type="button"
                    className={`velo-ai-color-ribbon__seg${active ? ' is-active' : ''}`}
                    style={{ flexGrow: grow, backgroundColor: color.hex }}
                    title={`搜同色系 ${color.hex.toUpperCase()} (${Math.round(
                      (grow / (totalColorRatio || hit.dominant_colors.length)) * 100,
                    )}%)`}
                    aria-label={`按颜色 ${color.hex.toUpperCase()} 搜索同色系`}
                    onClick={() => onSelectColor(color.hex)}
                  />
                );
              })}
            </div>

            <div className="velo-ai-inspector__swatch-list">
              {hit.dominant_colors.map((color, idx) => {
                const share =
                  totalColorRatio > 0 && Number.isFinite(color.ratio) && color.ratio > 0
                    ? Math.round((color.ratio / totalColorRatio) * 100)
                    : Math.round(100 / hit.dominant_colors.length);
                const active = hexEqual(selectedColorHex, color.hex);
                return (
                  <button
                    key={`${color.hex}-chip-${idx}`}
                    type="button"
                    className={`velo-ai-inspector__swatch-chip${active ? ' is-active' : ''}`}
                    onClick={() => onSelectColor(color.hex)}
                    title={`点击搜同色系 ${color.hex.toUpperCase()}`}
                  >
                    <span
                      className="velo-ai-dot"
                      style={{ backgroundColor: color.hex }}
                      aria-hidden="true"
                    />
                    <span className="velo-ai-inspector__swatch-hex">
                      {color.hex.toUpperCase()}
                    </span>
                    <span className="velo-ai-inspector__swatch-pct">{share}%</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Copyable OCR / Document Excerpt Box */}
        {hit.excerpt && hit.excerpt.trim().length > 0 && (
          <section className="velo-ai-inspector__card" aria-label="文本与 OCR 摘录">
            <div className="velo-ai-inspector__card-head">
              <span className="velo-ai-inspector__card-title">
                {hit.match_sources.includes('ocr') ? 'OCR 文字摘录' : '内容摘录'}
              </span>
              <button
                type="button"
                className="velo-ai-pill velo-ai-overview__compact-btn"
                onClick={() => void handleCopyText(hit.excerpt ?? '', 'excerpt')}
              >
                {copiedExcerpt ? '已复制' : '复制文字'}
              </button>
            </div>
            <p className="velo-ai-inspector__excerpt">{hit.excerpt}</p>
          </section>
        )}

        {/* File Path */}
        <section className="velo-ai-inspector__card" aria-label="文件路径">
          <div className="velo-ai-inspector__card-head">
            <span className="velo-ai-inspector__card-title">路径</span>
            <button
              type="button"
              className="velo-ai-pill velo-ai-overview__compact-btn"
              onClick={() => void handleCopyText(hit.path, 'path')}
            >
              {copiedPath ? '已复制' : '复制路径'}
            </button>
          </div>
          <code className="velo-ai-inspector__path" title={hit.path}>
            {hit.path}
          </code>
        </section>
      </div>

      {/* Primary Action Bar */}
      <footer className="velo-ai-inspector__actions">
        <button
          type="button"
          className="velo-ai-inspector__btn velo-ai-inspector__btn--primary"
          onClick={() => void onFindSimilar(hit)}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="6" />
            <path d="M20 20l-4-4" />
            <path d="M11 8v6M8 11h6" />
          </svg>
          <span>找相似款</span>
        </button>

        {onCopyImage && (
          <button
            type="button"
            className="velo-ai-inspector__btn"
            onClick={() => void onCopyImage(hit)}
          >
            复制图片
          </button>
        )}

        <button
          type="button"
          className="velo-ai-inspector__btn"
          onClick={() => void onOpenHit(hit)}
        >
          {openLabel}
        </button>

        {onQuickLook && (
          <button
            type="button"
            className="velo-ai-inspector__btn"
            onClick={() => void onQuickLook(hit)}
          >
            快速预览 (Space)
          </button>
        )}

        {onRevealInFinder && (
          <button
            type="button"
            className="velo-ai-inspector__btn"
            onClick={() => void onRevealInFinder(hit)}
          >
            访达定位
          </button>
        )}
      </footer>
    </aside>
  );
}
