import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { EditorInfo, FilePreviewKind, FilePreviewPayload, TrashResult } from '../types/velo';
import { formatTimestamp } from '../utils/format';
import { isImageFilePath } from '../utils/projectBadge';
import { formatBytes } from '../utils/veloQueryFilters';

export type PreviewInspectorProps = {
  path: string | null;
  editors?: readonly EditorInfo[];
  onClose: () => void;
  onOpen: (path: string) => void;
  onQuickLook: (path: string) => void;
  onRevealInFinder: (path: string) => void;
  onOpenInEditor?: (path: string, editorId: string) => void;
  onOpenInTerminal?: (path: string) => void;
  onCopyPath?: (path: string) => Promise<boolean> | boolean | void;
  onScopeDirectory: (directoryPath: string) => void;
  onTrash?: (paths: string[]) => Promise<TrashResult>;
  onTrashed?: (paths: string[]) => void;
  isPinned?: boolean;
  onTogglePin?: (path: string) => void;
  onCopyImage?: (path: string) => Promise<boolean> | boolean | void;
  onFindSimilarImage?: (path: string) => void;
};

const KIND_LABELS: Record<FilePreviewKind, string> = {
  image: '图片',
  text: '文本 / 代码',
  pdf: 'PDF 文档',
  video: '视频',
  audio: '音频',
  directory: '文件夹',
  archive: '归档压缩包',
  binary: '二进制文件',
};

function buildBreadcrumbs(parentPath: string): { label: string; fullPath: string }[] {
  if (!parentPath) return [];
  if (parentPath === '/') return [{ label: '/', fullPath: '/' }];
  const parts = parentPath.split('/').filter(Boolean);
  const crumbs: { label: string; fullPath: string }[] = [{ label: '/', fullPath: '/' }];
  let acc = '';
  for (const part of parts) {
    acc += `/${part}`;
    crumbs.push({ label: part, fullPath: acc });
  }
  return crumbs;
}

function renderKindIcon(kind: FilePreviewKind): React.JSX.Element {
  switch (kind) {
    case 'directory':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.2h7.5A2.5 2.5 0 0 1 21 8.7v8.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11z" />
        </svg>
      );
    case 'image':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
          <circle cx="9" cy="10" r="1.5" />
          <path d="M20.5 16l-4.5-4.5L7 20" />
        </svg>
      );
    case 'video':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
          <path d="M10 9.5l5 2.5-5 2.5v-5z" />
        </svg>
      );
    case 'audio':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM19 15.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z" />
          <path d="M9 17.5V6.5l10-2v11" />
        </svg>
      );
    case 'pdf':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 20V5A1.5 1.5 0 0 1 6.5 3.5z" />
          <path d="M14 3.5v4h4M8.5 13h7M8.5 16.5h5" />
        </svg>
      );
    case 'archive':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="4" y="4" width="16" height="4" rx="1" />
          <path d="M5.5 8v10.5A1.5 1.5 0 0 0 7 20h10a1.5 1.5 0 0 0 1.5-1.5V8" />
          <path d="M10 12h4" />
        </svg>
      );
    case 'text':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6.5 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5.5 20V5a1.5 1.5 0 0 1 1-1.5z" />
          <path d="M14 3.5v4h4M8.5 11.5h7M8.5 14.5h7M8.5 17.5h4.5" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6.5 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5.5 20V5a1.5 1.5 0 0 1 1-1.5z" />
          <path d="M14 3.5v4h4" />
        </svg>
      );
  }
}

export function PreviewInspector({
  path,
  editors = [],
  onClose,
  onOpen,
  onQuickLook,
  onRevealInFinder,
  onOpenInEditor,
  onOpenInTerminal,
  onCopyPath,
  onScopeDirectory,
  onTrash,
  onTrashed,
  isPinned = false,
  onTogglePin,
  onCopyImage,
  onFindSimilarImage,
}: PreviewInspectorProps): React.JSX.Element {
  const [payload, setPayload] = useState<FilePreviewPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copyImageStatus, setCopyImageStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);

  const requestSeqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const copiedImageTimerRef = useRef<number | null>(null);
  const editorMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setConfirmTrash(false);
    setTrashError(null);
    setEditorMenuOpen(false);
    setCopyStatus('idle');
    setCopyImageStatus('idle');

    if (debounceTimerRef.current != null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    if (!path) {
      requestSeqRef.current += 1;
      setPayload(null);
      setLoading(false);
      setError(null);
      return;
    }

    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setLoading(true);
    setError(null);

    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      invoke<FilePreviewPayload>('get_file_preview', { path })
        .then((result) => {
          if (requestSeqRef.current !== seq) return;
          setPayload(result);
          setLoading(false);
        })
        .catch((err) => {
          if (requestSeqRef.current !== seq) return;
          const message = err instanceof Error ? err.message : String(err);
          setError(message || '无法加载文件预览');
          setPayload(null);
          setLoading(false);
        });
    }, 120);

    return () => {
      requestSeqRef.current += 1;
      if (debounceTimerRef.current != null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [path]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current != null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      if (copiedImageTimerRef.current != null) {
        window.clearTimeout(copiedImageTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!editorMenuOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (editorMenuRef.current && !editorMenuRef.current.contains(event.target as Node)) {
        setEditorMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [editorMenuOpen]);

  const codeEditors = useMemo(
    () => editors.filter((editor) => editor.kind === 'editor'),
    [editors],
  );

  const breadcrumbs = useMemo(
    () => (payload ? buildBreadcrumbs(payload.parent) : []),
    [payload],
  );

  const handleCopyPath = useCallback(async () => {
    if (!payload) return;
    let ok = false;
    if (onCopyPath) {
      try {
        const res = await onCopyPath(payload.path);
        ok = res === true;
      } catch {
        ok = false;
      }
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(payload.path);
        ok = true;
      } catch {
        ok = false;
      }
    }
    setCopyStatus(ok ? 'copied' : 'failed');
    if (copiedTimerRef.current != null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => setCopyStatus('idle'), 1800);
  }, [onCopyPath, payload]);

  const handleCopyImage = useCallback(async () => {
    if (!payload || !onCopyImage) return;
    let ok = false;
    try {
      const res = await onCopyImage(payload.path);
      ok = res !== false;
    } catch {
      ok = false;
    }
    setCopyImageStatus(ok ? 'copied' : 'failed');
    if (copiedImageTimerRef.current != null) {
      window.clearTimeout(copiedImageTimerRef.current);
    }
    copiedImageTimerRef.current = window.setTimeout(() => setCopyImageStatus('idle'), 1800);
  }, [onCopyImage, payload]);

  const handleConfirmTrash = useCallback(async () => {
    if (!payload || trashing) return;
    setTrashing(true);
    setTrashError(null);
    try {
      const result = onTrash
        ? await onTrash([payload.path])
        : await invoke<TrashResult>('move_to_trash', { paths: [payload.path] });
      if (result.failed.length > 0) {
        setTrashError(result.failed[0].error || '移至废纸篓失败');
        setConfirmTrash(false);
      } else {
        setConfirmTrash(false);
        onTrashed?.(result.trashed);
      }
    } catch (err) {
      setTrashError(err instanceof Error ? err.message : String(err));
      setConfirmTrash(false);
    } finally {
      setTrashing(false);
    }
  }, [onTrash, onTrashed, payload, trashing]);

  return (
    <aside className="velo-inspector" aria-label="预览检查器">
      <div className="velo-inspector__header">
        <span className="velo-inspector__title">预览</span>
        <div className="velo-inspector__header-actions">
          {payload && onTogglePin ? (
            <button
              type="button"
              className={`velo-icon-btn velo-inspector-star-btn${isPinned ? ' is-pinned' : ''}`}
              aria-pressed={Boolean(isPinned)}
              onClick={() => onTogglePin(payload.path)}
              title={isPinned ? '取消首页置顶' : '置顶到首页'}
              aria-label={isPinned ? '取消首页置顶' : '置顶到首页'}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2.2l1.75 3.55 3.92.57-2.84 2.76.67 3.9L8 11.14 4.5 12.98l.67-3.9-2.84-2.76 3.92-.57L8 2.2z" />
              </svg>
            </button>
          ) : null}
          <button
            type="button"
            className="velo-icon-btn"
            onClick={onClose}
            title="关闭预览面板 (⌘I)"
            aria-label="关闭预览面板"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
            </svg>
          </button>
        </div>
      </div>

      {!path ? (
        <div className="velo-inspector__empty">
          <div className="velo-inspector__empty-icon">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
              <path d="M14.5 4.5v15" />
            </svg>
          </div>
          <p className="velo-inspector__empty-title">未选择项目</p>
          <p className="velo-inspector__empty-desc">
            单击结果查看详情与实时预览，按空格键可呼出原生 Quick Look。
          </p>
        </div>
      ) : loading ? (
        <div className="velo-inspector__body velo-inspector__skeleton" aria-busy="true">
          <div className="velo-skel velo-skel--stage" />
          <div className="velo-skel velo-skel--title" />
          <div className="velo-skel velo-skel--line" />
          <div className="velo-skel velo-skel--grid" />
        </div>
      ) : error ? (
        <div className="velo-inspector__empty velo-inspector__empty--error">
          <div className="velo-inspector__empty-icon">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v4.5M12 16h.01" />
            </svg>
          </div>
          <p className="velo-inspector__empty-title">预览加载失败</p>
          <p className="velo-inspector__empty-desc">{error}</p>
          <button
            type="button"
            className="velo-btn velo-btn--secondary"
            onClick={() => onRevealInFinder(path)}
          >
            在 Finder 中查看
          </button>
        </div>
      ) : payload ? (
        <div className="velo-inspector__body">
          {/* Visual Preview Stage */}
          <div className="velo-inspector__stage-wrap">
            {payload.thumbnailDataUrl ? (
              <button
                type="button"
                className="velo-inspector__stage velo-inspector__stage--media"
                onClick={() => onQuickLook(payload.path)}
                title="点击使用 Quick Look 预览"
              >
                <img src={payload.thumbnailDataUrl} alt={payload.name} />
                <span className="velo-inspector__stage-hint">
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z" />
                    <circle cx="8" cy="8" r="1.8" />
                  </svg>
                  Quick Look
                </span>
              </button>
            ) : payload.kind === 'text' && payload.textPreview !== null ? (
              <div className="velo-inspector__stage velo-inspector__stage--code">
                <pre className="velo-code-preview">{payload.textPreview || '(空文件)'}</pre>
                {payload.textTruncated ? (
                  <div className="velo-code-preview__truncated">
                    仅展示前段内容 · 按空格或点击“打开”查看全文
                  </div>
                ) : null}
              </div>
            ) : (
              <button
                type="button"
                className="velo-inspector__stage velo-inspector__stage--icon"
                onClick={() => onQuickLook(payload.path)}
                title="点击使用 Quick Look 预览"
              >
                <div className={`velo-inspector__glyph velo-inspector__glyph--${payload.kind}`}>
                  {renderKindIcon(payload.kind)}
                </div>
                {payload.extension ? (
                  <span className="velo-inspector__ext">{payload.extension.toUpperCase()}</span>
                ) : null}
              </button>
            )}
          </div>

          {/* Identity */}
          <div className="velo-inspector__identity">
            <h3 className="velo-inspector__name" title={payload.name}>
              {payload.name}
            </h3>
            <div className="velo-breadcrumbs" aria-label="所在目录路径">
              {breadcrumbs.map((crumb, index) => (
                <React.Fragment key={crumb.fullPath}>
                  {index > 0 ? <span className="velo-breadcrumbs__sep">/</span> : null}
                  <button
                    type="button"
                    className="velo-breadcrumbs__item"
                    onClick={() => onScopeDirectory(crumb.fullPath)}
                    title={`将搜索范围限定至 ${crumb.fullPath}`}
                  >
                    {crumb.label}
                  </button>
                </React.Fragment>
              ))}
            </div>
            {(payload.tags.length > 0 || payload.isSymlink || payload.readonly) && (
              <div className="velo-inspector__tags">
                {payload.isSymlink ? <span className="velo-tag velo-tag--muted">替身/软链</span> : null}
                {payload.readonly ? <span className="velo-tag velo-tag--muted">只读</span> : null}
                {payload.tags.map((tag) => (
                  <span key={tag} className="velo-tag">
                    {tag}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Metadata Table */}
          <dl className="velo-meta-grid">
            <div className="velo-meta-row">
              <dt>类型</dt>
              <dd>
                {KIND_LABELS[payload.kind]}
                {payload.extension ? ` (.${payload.extension})` : ''}
              </dd>
            </div>
            <div className="velo-meta-row">
              <dt>大小</dt>
              <dd className="velo-tabular">
                {payload.isDir ? (payload.childCount != null ? '文件夹' : '—') : formatBytes(payload.size)}
              </dd>
            </div>
            {payload.isDir && payload.childCount != null ? (
              <div className="velo-meta-row">
                <dt>子项数</dt>
                <dd className="velo-tabular">{payload.childCount.toLocaleString()} 项</dd>
              </div>
            ) : null}
            {payload.imageDimensions ? (
              <div className="velo-meta-row">
                <dt>分辨率</dt>
                <dd className="velo-tabular">
                  {payload.imageDimensions[0]} × {payload.imageDimensions[1]}
                </dd>
              </div>
            ) : null}
            <div className="velo-meta-row">
              <dt>修改时间</dt>
              <dd className="velo-tabular">{formatTimestamp(payload.mtime) ?? '—'}</dd>
            </div>
            <div className="velo-meta-row">
              <dt>创建时间</dt>
              <dd className="velo-tabular">{formatTimestamp(payload.ctime) ?? '—'}</dd>
            </div>
          </dl>

          {/* Actions */}
          <div className="velo-inspector__actions">
            <button
              type="button"
              className="velo-btn velo-btn--primary velo-btn--full"
              onClick={() => onOpen(payload.path)}
            >
              打开
            </button>
            {payload.kind === 'image' && isImageFilePath(payload.path) && onCopyImage ? (
              <button
                type="button"
                className={`velo-btn velo-btn--full velo-inspector-copy-img-btn${
                  copyImageStatus === 'copied'
                    ? ' is-copied'
                    : copyImageStatus === 'failed'
                      ? ' is-failed'
                      : ''
                }`}
                onClick={() => void handleCopyImage()}
                title="复制图像本体，可直接 ⌘V 粘贴到微信、飞书或文档"
              >
                {copyImageStatus !== 'copied' ? (
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <rect x="2.5" y="3" width="11" height="10" rx="1.8" />
                    <circle cx="6" cy="6.4" r="1" />
                    <path d="M13.5 10.5l-2.8-2.8-5.2 5.3" />
                  </svg>
                ) : null}
                <span>
                  {copyImageStatus === 'copied'
                    ? '✓ 已复制图片'
                    : copyImageStatus === 'failed'
                      ? '复制失败'
                      : '复制图片'}
                </span>
              </button>
            ) : null}
            {payload.kind === 'image' && isImageFilePath(payload.path) && onFindSimilarImage ? (
              <button
                type="button"
                className="velo-btn velo-btn--secondary velo-btn--full velo-inspector-similar-btn"
                onClick={() => onFindSimilarImage(payload.path)}
                title="使用 AI 多模态向量查找相似款图片"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M8 2.2l1.25 3.4L12.6 6.85 9.25 8.1 8 11.5 6.75 8.1 3.4 6.85l3.35-1.25L8 2.2z" />
                </svg>
                <span>找相似款</span>
              </button>
            ) : null}
            <div className="velo-inspector__action-row">
              <button
                type="button"
                className="velo-btn velo-btn--secondary"
                onClick={() => onRevealInFinder(payload.path)}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
                </svg>
                <span>Finder</span>
              </button>
              <button
                type="button"
                className="velo-btn velo-btn--secondary"
                onClick={() => onOpenInTerminal?.(payload.isDir ? payload.path : payload.parent)}
                disabled={!onOpenInTerminal}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M3.5 4.5L7 8l-3.5 3.5M8 11.5h4.5" />
                </svg>
                <span>终端</span>
              </button>
              <button
                type="button"
                className="velo-btn velo-btn--secondary"
                onClick={() => void handleCopyPath()}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  {copyStatus === 'copied' ? (
                    <path d="M3.5 8.5l3 3 6-7" />
                  ) : (
                    <>
                      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
                      <path d="M10.5 5.5V4a1 1 0 0 0-1-1h-5.5a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h1.5" />
                    </>
                  )}
                </svg>
                <span>
                  {copyStatus === 'copied'
                    ? '已复制'
                    : copyStatus === 'failed'
                      ? '复制失败'
                      : '路径'}
                </span>
              </button>
            </div>
            {copyStatus === 'failed' ? (
              <div className="velo-inline-error" role="alert">
                复制失败
              </div>
            ) : null}

            {codeEditors.length > 0 && onOpenInEditor ? (
              <div className="velo-inspector__editor-wrap" ref={editorMenuRef}>
                <button
                  type="button"
                  className="velo-btn velo-btn--secondary velo-btn--full"
                  onClick={() =>
                    codeEditors.length === 1
                      ? onOpenInEditor(payload.path, codeEditors[0].id)
                      : setEditorMenuOpen((prev) => !prev)
                  }
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />
                  </svg>
                  <span>
                    {codeEditors.length === 1
                      ? `用 ${codeEditors[0].name} 打开`
                      : '在编辑器中打开…'}
                  </span>
                </button>
                {editorMenuOpen && codeEditors.length > 1 ? (
                  <div className="velo-menu velo-menu--up" role="menu">
                    {codeEditors.map((editor) => (
                      <button
                        key={editor.id}
                        type="button"
                        role="menuitem"
                        className="velo-menu__item"
                        onClick={() => {
                          onOpenInEditor(payload.path, editor.id);
                          setEditorMenuOpen(false);
                        }}
                      >
                        {editor.name}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Inline-confirmed Trash */}
            {confirmTrash ? (
              <div className="velo-confirm-bar" role="alertdialog" aria-label="确认移至废纸篓">
                <span className="velo-confirm-bar__text">移至废纸篓？</span>
                <div className="velo-confirm-bar__actions">
                  <button
                    type="button"
                    className="velo-btn velo-btn--ghost"
                    disabled={trashing}
                    onClick={() => setConfirmTrash(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="velo-btn velo-btn--danger"
                    disabled={trashing}
                    onClick={() => void handleConfirmTrash()}
                  >
                    {trashing ? '处理中…' : '确认移除'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="velo-btn velo-btn--danger-ghost velo-btn--full"
                onClick={() => {
                  setTrashError(null);
                  setConfirmTrash(true);
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M3 4.5h10M6.2 4.5V3.3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.5 4.5l.6 8a1.2 1.2 0 0 0 1.2 1.1h3.4a1.2 1.2 0 0 0 1.2-1.1l.6-8" />
                </svg>
                <span>移至废纸篓</span>
              </button>
            )}

            {trashError ? <div className="velo-inline-error">{trashError}</div> : null}
          </div>
        </div>
      ) : null}
    </aside>
  );
}
