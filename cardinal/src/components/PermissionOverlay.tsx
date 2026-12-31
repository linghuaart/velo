import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { relaunch } from '@tauri-apps/plugin-process';
import { startNativeFileDrag } from '../utils/drag';
import {
  COPY_FEEDBACK_DURATION_MS,
  DEFAULT_VELO_BUNDLE_PATH,
  copyTextWithFallback,
  getVeloDragIconDataUrl,
} from '../utils/fdaHelpers';
import { IconClose16, IconFolder16, VeloEmblem as BaseVeloEmblem } from './icons';

export type PermissionOverlayProps = {
  title: string;
  description: string;
  steps: string[];
  statusMessage: string | null;
  onRequestPermission: () => void;
  disabled: boolean;
  actionLabel: string;
  appBundlePath?: string | null;
  onRevealAppInFinder?: (path: string) => void;
  onSkipToPersonalMode?: () => void;
  onClose?: () => void;
};

function VeloEmblem(): React.JSX.Element {
  return (
    <BaseVeloEmblem
      className="velo-onboarding-emblem"
      bgId="velo-emblem-bg"
      vId="velo-emblem-v"
    />
  );
}

export function PermissionOverlay({
  title,
  description,
  steps: _steps,
  statusMessage,
  onRequestPermission,
  disabled,
  actionLabel,
  appBundlePath,
  onRevealAppInFinder,
  onSkipToPersonalMode,
  onClose,
}: PermissionOverlayProps): React.JSX.Element {
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [isRelaunching, setIsRelaunching] = useState(false);
  const [relaunchError, setRelaunchError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const resolvedBundlePath = appBundlePath || DEFAULT_VELO_BUNDLE_PATH;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!onClose || typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  const handleDragAppStart = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      void startNativeFileDrag({
        paths: [resolvedBundlePath],
        icon: getVeloDragIconDataUrl(),
        mode: 'copy',
      });
    },
    [resolvedBundlePath],
  );

  const handleCopyPath = useCallback(async () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }

    const copied = await copyTextWithFallback(resolvedBundlePath);
    setCopyFeedback(
      copied ? '已复制 · 点 + 后按 ⌘⇧G 粘贴' : `请手动复制：${resolvedBundlePath}`,
    );

    copyTimerRef.current = window.setTimeout(() => {
      setCopyFeedback(null);
      copyTimerRef.current = null;
    }, COPY_FEEDBACK_DURATION_MS);
  }, [resolvedBundlePath]);

  const handleRelaunch = useCallback(async () => {
    if (isRelaunching) return;
    setRelaunchError(null);
    setIsRelaunching(true);
    try {
      await relaunch();
    } catch {
      setIsRelaunching(false);
      setRelaunchError('重启未触发，请按 ⌘Q 退出后重新打开 Velo');
    }
  }, [isRelaunching]);

  const summaryText = description || '解锁全盘与微信 / 企微 / 飞书文件极速检索';
  const liveMessage = relaunchError || copyFeedback || statusMessage || '正在自动检测权限状态…';

  return (
    <div className="permission-overlay">
      <div
        className="permission-card velo-onboarding-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="velo-onboarding-title"
      >
        {onClose ? (
          <button
            type="button"
            className="velo-icon-btn velo-onboarding-close"
            onClick={onClose}
            aria-label="关闭权限引导"
            title="关闭"
          >
            <IconClose16 />
          </button>
        ) : null}

        <header className="velo-onboarding-header">
          <div className="velo-onboarding-brand">
            <VeloEmblem />
            <div className="velo-onboarding-headings">
              <h1 id="velo-onboarding-title">{title}</h1>
              <p className="velo-onboarding-subtitle">{summaryText}</p>
            </div>
          </div>
        </header>

        <section className="velo-onboarding-drag-zone" aria-label="拖拽授权区域">
          <div
            className="velo-drag-tile"
            draggable={true}
            onDragStart={handleDragAppStart}
            title={resolvedBundlePath}
          >
            <VeloEmblem />
            <div className="velo-drag-tile__meta">
              <span className="velo-drag-tile__name">Velo.app</span>
              <span className="velo-drag-tile__hint">按住拖入「完全磁盘访问权限」列表</span>
            </div>
            <svg className="velo-drag-tile__grip" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="5.5" cy="4" r="1.1" />
              <circle cx="10.5" cy="4" r="1.1" />
              <circle cx="5.5" cy="8" r="1.1" />
              <circle cx="10.5" cy="8" r="1.1" />
              <circle cx="5.5" cy="12" r="1.1" />
              <circle cx="10.5" cy="12" r="1.1" />
            </svg>
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexWrap: 'wrap',
              gap: '8px',
            }}
          >
            <button
              type="button"
              className="velo-btn velo-btn--ghost velo-onboarding-reveal-btn"
              onClick={() => void handleCopyPath()}
              title={`复制 ${resolvedBundlePath}`}
            >
              <span>复制路径 (⌘⇧G)</span>
            </button>
            {onRevealAppInFinder && appBundlePath ? (
              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-onboarding-reveal-btn"
                onClick={() => onRevealAppInFinder(appBundlePath)}
              >
                <IconFolder16 />
                <span>在访达中定位 Velo.app</span>
              </button>
            ) : null}
          </div>
        </section>

        <div className="velo-onboarding-status" role="status" aria-live="polite">
          <span className="velo-pulse-dot" aria-hidden="true" />
          <span>{liveMessage}</span>
        </div>

        <footer className="permission-actions velo-onboarding-actions">
          <button
            type="button"
            className="velo-btn velo-btn--primary velo-onboarding-primary-btn"
            onClick={() => void handleRelaunch()}
            disabled={isRelaunching}
          >
            {isRelaunching ? '正在重启 Velo…' : '我已开启，立即重启生效'}
          </button>
          <button
            type="button"
            className="velo-btn velo-btn--ghost velo-onboarding-primary-btn"
            onClick={onRequestPermission}
            disabled={disabled}
          >
            {actionLabel || '打开系统设置'}
          </button>
          {onSkipToPersonalMode ? (
            <button
              type="button"
              className="velo-onboarding-skip-link"
              onClick={onSkipToPersonalMode}
            >
              稍后再说，先继续使用个人目录模式 →
            </button>
          ) : null}
        </footer>
      </div>
    </div>
  );
}
