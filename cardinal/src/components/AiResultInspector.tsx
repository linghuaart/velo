import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AI_CRAFT_TAG_PRESETS,
  AI_MODALITY_LABELS,
  type AiSearchHit,
  type FileModality,
  type MatchSource,
} from '../types/ai';
import { AI_MODALITY_COLORS } from '../types/aiVisual';
import { useAiSingleThumbnail } from '../hooks/useAiThumbnails';
import { formatBytes } from '../utils/veloQueryFilters';
import { renderHighlightedText, sanitizeDisplayExcerpt } from '../utils/aiHighlight';

export type AiResultInspectorProps = {
  hit: AiSearchHit | null;
  selectedColorHex?: string | null;
  highlightTerms?: readonly string[];
  onClose: () => void;
  onSelectColor: (hex: string) => void;
  onSelectTag?: (tag: string) => void;
  onFilterFolder?: (folderPath: string) => void;
  onSaveAnnotation?: (
    path: string,
    payload: { tags: string[]; note: string | null; starred: boolean },
  ) => Promise<boolean | void> | boolean | void;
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

function parentDirOf(path: string): string | null {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return null;
  return normalized.slice(0, idx);
}

function computeMatchTierLabel(hit: AiSearchHit): { label: string; className: string } | null {
  if (hit.z_score != null && Number.isFinite(hit.z_score)) {
    if (hit.z_score >= 2.0) {
      return {
        label: '高度匹配',
        className: 'velo-ai-tier-badge velo-ai-tier-badge--high',
      };
    }
    if (hit.z_score >= 1.35) {
      return {
        label: '强相关',
        className: 'velo-ai-tier-badge velo-ai-tier-badge--strong',
      };
    }
    return {
      label: '语义参考',
      className: 'velo-ai-tier-badge',
    };
  }
  return null;
}

export function AiResultInspector({
  hit,
  selectedColorHex = null,
  highlightTerms,
  onClose,
  onSelectColor,
  onSelectTag,
  onFilterFolder,
  onSaveAnnotation,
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
  const [tagInput, setTagInput] = useState('');
  const [localTags, setLocalTags] = useState<string[]>(hit?.tags ?? []);
  const [localStarred, setLocalStarred] = useState<boolean>(Boolean(hit?.starred));
  const [noteDraft, setNoteDraft] = useState<string>(hit?.note ?? '');
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const activePathRef = useRef<string | null>(hit?.path ?? null);
  const hitPropRef = useRef<AiSearchHit | null>(hit);
  hitPropRef.current = hit;
  const lastSavedNoteRef = useRef<string | null>(hit?.note ?? null);
  const latestDraftRef = useRef<{ tags: string[]; note: string; starred: boolean }>({
    tags: hit?.tags ?? [],
    note: hit?.note ?? '',
    starred: Boolean(hit?.starred),
  });
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const saveGenRef = useRef<number>(0);
  const pendingSavesRef = useRef<number>(0);
  const noticeTimerRef = useRef<number | null>(null);

  // Full reset ONLY when switching to a different file path (never wipe savedNotice on self-save echo).
  useEffect(() => {
    const nextPath = hit?.path ?? null;
    const nextTags = hit?.tags ?? [];
    const nextNote = hit?.note ?? '';
    const nextStarred = Boolean(hit?.starred);
    saveGenRef.current += 1;
    pendingSavesRef.current = 0;
    activePathRef.current = nextPath;
    lastSavedNoteRef.current = hit?.note ?? null;
    latestDraftRef.current = { tags: nextTags, note: nextNote, starred: nextStarred };
    setCopiedExcerpt(false);
    setCopiedPath(false);
    setTagInput('');
    setLocalTags(nextTags);
    setLocalStarred(nextStarred);
    setNoteDraft(nextNote);
    setIsSavingNote(false);
    setSavedNotice(false);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hit?.path]);

  // Sync external updates (e.g. batch tagging) for the same file ONLY when idle.
  useEffect(() => {
    if (!hit || pendingSavesRef.current > 0) return;
    const propTags = hit.tags ?? [];
    const propStarred = Boolean(hit.starred);
    setLocalTags(propTags);
    setLocalStarred(propStarred);
    latestDraftRef.current.tags = propTags;
    latestDraftRef.current.starred = propStarred;
    const propNote = hit.note ?? '';
    if (latestDraftRef.current.note === (lastSavedNoteRef.current ?? '')) {
      setNoteDraft(propNote);
      latestDraftRef.current.note = propNote;
    }
    lastSavedNoteRef.current = hit.note ?? null;
  }, [hit]);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const currentTags = localTags;
  const currentStarred = localStarred;

  const commitAnnotation = useCallback(
    (next: { tags: string[]; note: string | null; starred: boolean }) => {
      const targetPath = activePathRef.current;
      if (!targetPath || !onSaveAnnotation) return;

      const gen = saveGenRef.current;
      // Optimistically advance latestDraftRef synchronously so back-to-back clicks / blur+click never clobber.
      latestDraftRef.current = {
        tags: next.tags,
        note: next.note ?? '',
        starred: next.starred,
      };
      setLocalTags(next.tags);
      setLocalStarred(next.starred);
      pendingSavesRef.current += 1;
      setIsSavingNote(true);

      const snapshot = {
        tags: [...next.tags],
        note: next.note,
        starred: next.starred,
      };

      saveQueueRef.current = saveQueueRef.current
        .catch(() => {})
        .then(async () => {
          let succeeded = false;
          try {
            const res = await onSaveAnnotation(targetPath, snapshot);
            succeeded = res !== false;
          } catch {
            succeeded = false;
          } finally {
            if (saveGenRef.current === gen && activePathRef.current === targetPath) {
              pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1);
              if (pendingSavesRef.current === 0) {
                setIsSavingNote(false);
              }
              if (succeeded) {
                lastSavedNoteRef.current = snapshot.note;
                setSavedNotice(true);
                if (noticeTimerRef.current !== null) {
                  window.clearTimeout(noticeTimerRef.current);
                }
                noticeTimerRef.current = window.setTimeout(() => {
                  setSavedNotice(false);
                  noticeTimerRef.current = null;
                }, 1400);
              } else if (pendingSavesRef.current === 0) {
                // Revert optimistic controls to persisted props on save failure.
                const persisted = hitPropRef.current;
                if (persisted && persisted.path === targetPath) {
                  const fallbackTags = persisted.tags ?? [];
                  const fallbackStarred = Boolean(persisted.starred);
                  setLocalTags(fallbackTags);
                  setLocalStarred(fallbackStarred);
                  latestDraftRef.current = {
                    tags: fallbackTags,
                    note: latestDraftRef.current.note,
                    starred: fallbackStarred,
                  };
                }
              }
            }
          }
        });
    },
    [onSaveAnnotation],
  );

  const handleAddTag = useCallback(
    (raw: string) => {
      const clean = raw.trim().replace(/^#+/, '').trim();
      if (!clean || !activePathRef.current) return;
      const draft = latestDraftRef.current;
      if (draft.tags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
        setTagInput('');
        return;
      }
      setTagInput('');
      commitAnnotation({
        tags: [...draft.tags, clean],
        note: draft.note.trim() || null,
        starred: draft.starred,
      });
    },
    [commitAnnotation],
  );

  const handleRemoveTag = useCallback(
    (target: string) => {
      if (!activePathRef.current) return;
      const draft = latestDraftRef.current;
      commitAnnotation({
        tags: draft.tags.filter((t) => t !== target),
        note: draft.note.trim() || null,
        starred: draft.starred,
      });
    },
    [commitAnnotation],
  );

  const handleToggleStar = useCallback(() => {
    if (!activePathRef.current) return;
    const draft = latestDraftRef.current;
    commitAnnotation({
      tags: draft.tags,
      note: draft.note.trim() || null,
      starred: !draft.starred,
    });
  }, [commitAnnotation]);

  const handleSaveNote = useCallback(() => {
    if (!activePathRef.current) return;
    const draft = latestDraftRef.current;
    const normalized = draft.note.trim() || null;
    if (normalized === lastSavedNoteRef.current) return;
    commitAnnotation({
      tags: draft.tags,
      note: normalized,
      starred: draft.starred,
    });
  }, [commitAnnotation]);

  const confidence = useMemo(() => (hit ? computeConfidence(hit) : null), [hit]);
  const locationLabel = useMemo(() => (hit ? formatLocationLabel(hit) : null), [hit]);
  const matchTier = useMemo(() => (hit ? computeMatchTierLabel(hit) : null), [hit]);
  const parentDir = useMemo(() => (hit ? parentDirOf(hit.path) : null), [hit]);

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
            {renderHighlightedText(hit.filename, highlightTerms)}
          </h3>
        </div>
        <div className="velo-ai-inspector__header-actions">
          {onSaveAnnotation && (
            <button
              type="button"
              className={`velo-ai-star-btn${currentStarred ? ' is-starred' : ''}`}
              onClick={handleToggleStar}
              aria-label={currentStarred ? '取消收藏' : '收藏素材'}
              aria-pressed={currentStarred}
              title={currentStarred ? '已收藏（点击取消）' : '加入收藏'}
            >
              {currentStarred ? '★' : '☆'}
            </button>
          )}
          <button
            type="button"
            className="velo-ai-clear-btn velo-ai-inspector__close"
            onClick={onClose}
            aria-label="关闭检查器"
            title="关闭检查器 (Esc)"
          >
            ×
          </button>
        </div>
      </header>

      <div className="velo-ai-inspector__scroll">
        {/* High-res Thumbnail Preview */}
        <div
          className="velo-ai-inspector__preview"
          style={onQuickLook ? { cursor: 'zoom-in' } : undefined}
          onClick={() => {
            if (onQuickLook) {
              void onQuickLook(hit);
            }
          }}
          onDoubleClick={() => void onOpenHit(hit)}
          title={onQuickLook ? '单击快速预览 · 双击打开文件' : '双击打开文件'}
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
              {matchTier && (
                <span className={matchTier.className}>
                  {matchTier.label}
                </span>
              )}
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

        {/* Custom Tags & Craft Note Card (Indexed immediately into CJK FTS5) */}
        {onSaveAnnotation && (
          <section className="velo-ai-inspector__card" aria-label="标签与工艺备注">
            <div className="velo-ai-inspector__card-head">
              <span className="velo-ai-inspector__card-title">标签与备注（秒搜生效）</span>
              {savedNotice ? (
                <span className="velo-ai-badge velo-ai-badge--ready">已入库</span>
              ) : isSavingNote ? (
                <span className="velo-ai-inspector__hint">保存中…</span>
              ) : null}
            </div>

            {currentTags.length > 0 && (
              <div className="velo-ai-inspector__tag-list">
                {currentTags.map((tag) => (
                  <span key={tag} className="velo-ai-tag-chip velo-ai-tag-chip--editable">
                    <button
                      type="button"
                      className="velo-ai-tag-chip__label"
                      onClick={() => onSelectTag?.(tag)}
                      title={`按标签 #${tag} 筛选`}
                    >
                      #{tag}
                    </button>
                    <button
                      type="button"
                      className="velo-ai-tag-chip__remove"
                      aria-label={`移除标签 ${tag}`}
                      onClick={() => handleRemoveTag(tag)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="velo-ai-inspector__tag-input-row">
              <input
                type="text"
                className="velo-ai-input velo-ai-inspector__tag-input"
                aria-label="添加自定义标签"
                placeholder="输入标签如 掐丝珐琅、SKU-A102 按回车"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddTag(tagInput);
                  }
                }}
              />
              <button
                type="button"
                className="velo-btn velo-btn--secondary velo-btn--xs"
                disabled={!tagInput.trim()}
                onClick={() => handleAddTag(tagInput)}
              >
                添加
              </button>
            </div>

            <div className="velo-ai-inspector__preset-tags">
              {AI_CRAFT_TAG_PRESETS.filter(
                (preset) => !currentTags.some((t) => t.toLowerCase() === preset.toLowerCase()),
              )
                .slice(0, 6)
                .map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="velo-ai-preset-tag-btn"
                    onClick={() => handleAddTag(preset)}
                  >
                    + {preset}
                  </button>
                ))}
            </div>

            <textarea
              className="velo-ai-inspector__note-input"
              aria-label="工艺与款号备注"
              placeholder="补充款号、工艺（掐丝/烧蓝/滴油）、客户或用途备注，失焦自动保存并立刻可搜…"
              rows={2}
              value={noteDraft}
              onChange={(e) => {
                const val = e.target.value;
                setNoteDraft(val);
                latestDraftRef.current.note = val;
              }}
              onBlur={handleSaveNote}
            />
          </section>
        )}

        {/* Copyable OCR / Document Excerpt Box */}
        {(() => {
          const cleanExcerpt = sanitizeDisplayExcerpt(hit.excerpt);
          if (!cleanExcerpt) return null;
          return (
            <section className="velo-ai-inspector__card" aria-label="文本与 OCR 摘录">
              <div className="velo-ai-inspector__card-head">
                <span className="velo-ai-inspector__card-title">
                  {hit.match_sources.includes('ocr') ? 'OCR 文字摘录' : '内容摘录'}
                </span>
                <button
                  type="button"
                  className="velo-ai-pill velo-ai-overview__compact-btn"
                  onClick={() => void handleCopyText(cleanExcerpt, 'excerpt')}
                >
                  {copiedExcerpt ? '已复制' : '复制文字'}
                </button>
              </div>
              <p className="velo-ai-inspector__excerpt">
                {renderHighlightedText(cleanExcerpt, highlightTerms)}
              </p>
            </section>
          );
        })()}

        {/* File Path */}
        <section className="velo-ai-inspector__card" aria-label="文件路径">
          <div className="velo-ai-inspector__card-head">
            <span className="velo-ai-inspector__card-title">路径</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {onFilterFolder && parentDir && (
                <button
                  type="button"
                  className="velo-ai-pill velo-ai-overview__compact-btn"
                  title={`筛选目录 ${parentDir}`}
                  onClick={() => onFilterFolder(parentDir)}
                >
                  看同目录
                </button>
              )}
              <button
                type="button"
                className="velo-ai-pill velo-ai-overview__compact-btn"
                onClick={() => void handleCopyText(hit.path, 'path')}
              >
                {copiedPath ? '已复制' : '复制路径'}
              </button>
            </div>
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
