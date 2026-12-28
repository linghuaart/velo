import React, { useCallback, useEffect } from 'react';
import type { DragEvent } from 'react';
import { startNativeFileDrag } from '../utils/drag';

let cachedDragGhostIcon: string | null = null;

function getVeloDragIconDataUrl(): string | undefined {
  if (cachedDragGhostIcon) {
    return cachedDragGhostIcon;
  }
  if (typeof document === 'undefined') {
    return undefined;
  }
  try {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    // Rounded titanium-graphite squircle tile
    const r = 15;
    ctx.beginPath();
    ctx.moveTo(r + 2, 2);
    ctx.lineTo(size - r - 2, 2);
    ctx.quadraticCurveTo(size - 2, 2, size - 2, r + 2);
    ctx.lineTo(size - 2, size - r - 2);
    ctx.quadraticCurveTo(size - 2, size - 2, size - r - 2, size - 2);
    ctx.lineTo(r + 2, size - 2);
    ctx.quadraticCurveTo(2, size - 2, 2, size - r - 2);
    ctx.lineTo(2, r + 2);
    ctx.quadraticCurveTo(2, 2, r + 2, 2);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, 0, size, size);
    grad.addColorStop(0, '#2c3038');
    grad.addColorStop(1, '#111216');
    ctx.fillStyle = grad;
    ctx.fill();

    // Brushed-silver geometric V
    ctx.fillStyle = '#f2f4f8';
    ctx.beginPath();
    ctx.moveTo(18, 19);
    ctx.lineTo(31, 46);
    ctx.lineTo(35, 46);
    ctx.lineTo(47, 19);
    ctx.lineTo(40.5, 19);
    ctx.lineTo(33, 36.5);
    ctx.lineTo(25, 19);
    ctx.closePath();
    ctx.fill();

    // Vermilion spark dot
    ctx.fillStyle = '#ff5a36';
    ctx.beginPath();
    ctx.arc(47, 44, 4.2, 0, Math.PI * 2);
    ctx.fill();

    cachedDragGhostIcon = canvas.toDataURL('image/png');
    return cachedDragGhostIcon;
  } catch {
    return undefined;
  }
}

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
    <svg className="velo-onboarding-emblem" viewBox="0 0 40 40" aria-hidden="true">
      <defs>
        <linearGradient id="velo-emblem-bg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#2c3038" />
          <stop offset="55%" stopColor="#1c1e24" />
          <stop offset="100%" stopColor="#111216" />
        </linearGradient>
        <linearGradient id="velo-emblem-v" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#c7cbd4" />
        </linearGradient>
      </defs>
      <rect
        x="1.5"
        y="1.5"
        width="37"
        height="37"
        rx="10"
        fill="url(#velo-emblem-bg)"
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="1"
      />
      <path
        d="M11.5 12.2L19.4 28.6L21.9 28.6L29.2 12.2L25.2 12.2L20.6 22.9L15.7 12.2Z"
        fill="url(#velo-emblem-v)"
      />
      <circle cx="29.4" cy="27.4" r="2.6" fill="#ff5a36" />
    </svg>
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
      if (!appBundlePath) return;
      void startNativeFileDrag({
        paths: [appBundlePath],
        icon: getVeloDragIconDataUrl(),
        mode: 'copy',
      });
    },
    [appBundlePath],
  );

  const summaryText = description || '开启后即可亚毫秒级搜索全盘、微信文件与系统目录';
  const liveMessage = statusMessage || '正在自动检测权限状态…';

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
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
            </svg>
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

        {appBundlePath ? (
          <section className="velo-onboarding-drag-zone" aria-label="拖拽授权区域">
            <div
              className="velo-drag-tile"
              draggable={true}
              onDragStart={handleDragAppStart}
              title={appBundlePath}
            >
              <VeloEmblem />
              <div className="velo-drag-tile__meta">
                <span className="velo-drag-tile__name">Velo.app</span>
                <span className="velo-drag-tile__hint">按住拖入系统设置列表</span>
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
            <p className="velo-onboarding-drag-caption">
              直接将此 Velo 图标拖入右侧「完全磁盘访问权限」列表，免去翻找文件夹
            </p>
            {onRevealAppInFinder ? (
              <button
                type="button"
                className="velo-btn velo-btn--ghost velo-onboarding-reveal-btn"
                onClick={() => onRevealAppInFinder(appBundlePath)}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
                </svg>
                <span>在访达中定位 Velo.app</span>
              </button>
            ) : null}
          </section>
        ) : null}

        <ol className="velo-onboarding-steps">
          <li className="velo-onboarding-step">
            <span className="velo-onboarding-step__num" aria-hidden="true">
              1
            </span>
            <span className="velo-onboarding-step__text">
              点击下方按钮将直达「隐私与安全性 → 完全磁盘访问权限」；
            </span>
          </li>
          <li className="velo-onboarding-step">
            <span className="velo-onboarding-step__num" aria-hidden="true">
              2
            </span>
            <span className="velo-onboarding-step__text">
              {appBundlePath ? (
                <>
                  拖入上方 <strong>Velo.app</strong>（或点 <code>+</code> 选取）并开启开关；
                </>
              ) : (
                <>
                  点击列表左下角 <code>+</code> 选取 <strong>Velo.app</strong> 并开启开关；
                </>
              )}
            </span>
          </li>
          <li className="velo-onboarding-step velo-onboarding-step--callout">
            <span className="velo-onboarding-step__num" aria-hidden="true">
              3
            </span>
            <span className="velo-onboarding-step__text">
              <strong>
                若系统弹出确认框，请点击左下角「绕过系统保护」并验证指纹，随后重启 Velo
              </strong>
              。
            </span>
          </li>
        </ol>

        <div className="velo-onboarding-status" role="status" aria-live="polite">
          <span className="velo-pulse-dot" aria-hidden="true" />
          <span>{liveMessage}</span>
        </div>

        <footer className="permission-actions velo-onboarding-actions">
          <button
            type="button"
            className="velo-btn velo-btn--primary velo-onboarding-primary-btn"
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
