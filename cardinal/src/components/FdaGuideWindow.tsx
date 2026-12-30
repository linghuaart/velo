import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { relaunch } from '@tauri-apps/plugin-process';
import { checkFullDiskAccessPermission } from 'tauri-plugin-macos-permissions-api';
import { startNativeFileDrag } from '../utils/drag';
import './FdaGuideWindow.css';

export type CodeSignInfo = {
  isAdhoc: boolean;
  identity: string | null;
  teamId: string | null;
  bundlePath: string | null;
};

const DEFAULT_VELO_BUNDLE_PATH = '/Applications/Velo.app';
const FDA_POLL_INTERVAL_MS = 1200;
const COPY_FEEDBACK_DURATION_MS = 2200;
const AUTO_CLOSE_DELAY_MS = 1600;
const FDA_GRANTED_EVENT = 'fda_permission_granted';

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

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback for WKWebView environments.
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

function VeloGuideEmblem({ idSuffix }: { idSuffix: string }): React.JSX.Element {
  const bgId = `velo-fda-bg-${idSuffix}`;
  const vId = `velo-fda-v-${idSuffix}`;
  return (
    <svg className="fda-guide-emblem" viewBox="0 0 40 40" aria-hidden="true">
      <defs>
        <linearGradient id={bgId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#2c3038" />
          <stop offset="55%" stopColor="#1c1e24" />
          <stop offset="100%" stopColor="#111216" />
        </linearGradient>
        <linearGradient id={vId} x1="0%" y1="0%" x2="100%" y2="100%">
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
        fill={`url(#${bgId})`}
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="1"
      />
      <path
        d="M11.5 12.2L19.4 28.6L21.9 28.6L29.2 12.2L25.2 12.2L20.6 22.9L15.7 12.2Z"
        fill={`url(#${vId})`}
      />
      <circle cx="29.4" cy="27.4" r="2.6" fill="#ff5a36" />
    </svg>
  );
}

export function FdaGuideWindow(): React.JSX.Element {
  const [codeSignInfo, setCodeSignInfo] = useState<CodeSignInfo | null>(null);
  const [appBundlePath, setAppBundlePath] = useState<string | null>(null);
  const [isGranted, setIsGranted] = useState(false);
  const [autoCloseCancelled, setAutoCloseCancelled] = useState(false);
  const [isRelaunching, setIsRelaunching] = useState(false);
  const [relaunchError, setRelaunchError] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ text: string; isError: boolean } | null>(null);

  const hasGrantedRef = useRef(false);
  const isCheckingRef = useRef(false);
  const userInteractedRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const autoCloseTimerRef = useRef<number | null>(null);

  const resolvedBundlePath = codeSignInfo?.bundlePath || appBundlePath || DEFAULT_VELO_BUNDLE_PATH;
  const showAdhocTip = codeSignInfo?.isAdhoc === true;

  const clearAutoCloseTimer = useCallback(() => {
    if (autoCloseTimerRef.current !== null) {
      window.clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
  }, []);

  const markUserInteracted = useCallback(() => {
    userInteractedRef.current = true;
    setAutoCloseCancelled(true);
    clearAutoCloseTimer();
  }, [clearAutoCloseTimer]);

  const closeWindow = useCallback(async () => {
    clearAutoCloseTimer();
    try {
      await invoke('close_fda_guide_window');
    } catch {
      try {
        await getCurrentWindow().close();
      } catch {
        // Ignore in non-Tauri preview/test contexts.
      }
    }
  }, [clearAutoCloseTimer]);

  const handleUserClose = useCallback(() => {
    markUserInteracted();
    void closeWindow();
  }, [closeWindow, markUserInteracted]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.add('fda-guide-mode');
    return () => {
      document.documentElement.classList.remove('fda-guide-mode');
    };
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (autoCloseTimerRef.current !== null) {
        window.clearTimeout(autoCloseTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const loadAppMetadata = async () => {
      const [signResult, pathResult] = await Promise.allSettled([
        invoke<CodeSignInfo>('get_code_sign_info'),
        invoke<string | null>('get_app_bundle_path'),
      ]);

      if (cancelled) return;

      if (signResult.status === 'fulfilled' && signResult.value) {
        setCodeSignInfo(signResult.value);
      }
      if (pathResult.status === 'fulfilled' && typeof pathResult.value === 'string') {
        const trimmed = pathResult.value.trim();
        if (trimmed.length > 0) {
          setAppBundlePath(trimmed);
        }
      }
    };

    void loadAppMetadata();

    return () => {
      cancelled = true;
    };
  }, []);

  const checkPermission = useCallback(async () => {
    if (hasGrantedRef.current || isCheckingRef.current) {
      return;
    }
    isCheckingRef.current = true;
    try {
      const granted = await checkFullDiskAccessPermission();
      if (granted && !hasGrantedRef.current) {
        hasGrantedRef.current = true;
        setIsGranted(true);
        setRelaunchError(null);
        try {
          await emit(FDA_GRANTED_EVENT);
        } catch {
          // Best-effort event broadcast.
        }
        if (!userInteractedRef.current) {
          clearAutoCloseTimer();
          autoCloseTimerRef.current = window.setTimeout(() => {
            if (!userInteractedRef.current) {
              void closeWindow();
            }
          }, AUTO_CLOSE_DELAY_MS);
        }
      }
    } catch {
      // Ignore transient check errors during background polling.
    } finally {
      isCheckingRef.current = false;
    }
  }, [clearAutoCloseTimer, closeWindow]);

  useEffect(() => {
    void checkPermission();

    const intervalId = window.setInterval(() => {
      void checkPermission();
    }, FDA_POLL_INTERVAL_MS);

    const handleFocus = () => {
      void checkPermission();
    };

    window.addEventListener('focus', handleFocus);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', handleFocus);
    };
  }, [checkPermission]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleUserClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [handleUserClose]);

  const handleDragStart = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      markUserInteracted();
      event.preventDefault();
      void startNativeFileDrag({
        paths: [resolvedBundlePath],
        icon: getVeloDragIconDataUrl(),
        mode: 'copy',
      });
    },
    [markUserInteracted, resolvedBundlePath],
  );

  const handleCopyPath = useCallback(async () => {
    markUserInteracted();

    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }

    const copied = await copyTextWithFallback(resolvedBundlePath);
    if (copied) {
      setCopyFeedback({ text: '已复制 · 点 + 后按 ⌘⇧G 粘贴', isError: false });
    } else {
      setCopyFeedback({ text: `请手动复制：${resolvedBundlePath}`, isError: true });
    }

    copyTimerRef.current = window.setTimeout(() => {
      setCopyFeedback(null);
      copyTimerRef.current = null;
    }, COPY_FEEDBACK_DURATION_MS);
  }, [markUserInteracted, resolvedBundlePath]);

  const handleRevealInFinder = useCallback(async () => {
    markUserInteracted();
    try {
      await invoke('open_in_finder', { path: resolvedBundlePath });
    } catch {
      // Ignore if Finder reveal is unavailable in current context.
    }
  }, [markUserInteracted, resolvedBundlePath]);

  const handleReopenSettings = useCallback(async () => {
    markUserInteracted();
    try {
      await invoke('open_full_disk_access_settings');
    } catch {
      // Ignore if System Settings cannot be opened in current context.
    }
  }, [markUserInteracted]);

  const handleRelaunch = useCallback(async () => {
    if (isRelaunching) return;
    markUserInteracted();
    setRelaunchError(null);
    setIsRelaunching(true);
    try {
      await relaunch();
    } catch {
      setIsRelaunching(false);
      setRelaunchError('重启未触发，请按 ⌘Q 退出后重新打开 Velo');
    }
  }, [isRelaunching, markUserInteracted]);

  return (
    <main className="fda-guide-window" aria-label="开启完全磁盘访问权限">
      <div className="fda-guide-titlebar" data-tauri-drag-region>
        <div className="fda-guide-titlebar-spacer" data-tauri-drag-region />
        <div className="fda-guide-header-actions" data-tauri-drag-region>
          <span
            className={`fda-guide-pill${isGranted ? ' fda-guide-pill--granted' : ''}`}
            role="status"
            aria-live="polite"
            data-tauri-drag-region
          >
            {isGranted ? (
              '已授权 ✓'
            ) : (
              <>
                <span className="fda-guide-pill-dot" aria-hidden="true" />
                等待授权
              </>
            )}
          </span>
          <button
            type="button"
            className="fda-guide-close-btn"
            onClick={handleUserClose}
            aria-label="关闭授权引导窗口"
            title="关闭 (Esc)"
          >
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
            </svg>
          </button>
        </div>
      </div>

      <header className="fda-guide-header" data-tauri-drag-region>
        <div className="fda-guide-brand" data-tauri-drag-region>
          <VeloGuideEmblem idSuffix="header" />
          <h1 className="fda-guide-title" data-tauri-drag-region>
            开启完全磁盘访问权限
          </h1>
        </div>
      </header>

      <p className="fda-guide-benefit">
        解锁全盘与微信 / 企微 / 飞书文件极速检索 · 窗口保持置顶，方便对照右侧系统设置操作
      </p>

      <div
        className="fda-guide-drag-card"
        draggable={true}
        onDragStart={handleDragStart}
        title={resolvedBundlePath}
        aria-label="按住拖入系统设置的完全磁盘访问权限列表"
      >
        <div className="fda-guide-drag-row">
          <svg className="fda-guide-drag-grip" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="5.5" cy="4" r="1.15" />
            <circle cx="10.5" cy="4" r="1.15" />
            <circle cx="5.5" cy="8" r="1.15" />
            <circle cx="10.5" cy="8" r="1.15" />
            <circle cx="5.5" cy="12" r="1.15" />
            <circle cx="10.5" cy="12" r="1.15" />
          </svg>
          <VeloGuideEmblem idSuffix="tile" />
          <div className="fda-guide-drag-meta">
            <span className="fda-guide-app-name">Velo.app</span>
            <span className="fda-guide-app-path">{resolvedBundlePath}</span>
          </div>
        </div>
        <span className="fda-guide-drag-cue">直接拖入右侧「完全磁盘访问权限」列表 →</span>
      </div>

      <div className="fda-guide-fallback-wrap">
        <div className="fda-guide-fallback-row">
          <button
            type="button"
            className={`fda-guide-chip-btn${copyFeedback && !copyFeedback.isError ? ' fda-guide-chip-btn--active' : ''}`}
            onClick={() => void handleCopyPath()}
            title={`复制 ${resolvedBundlePath}`}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="5" y="5" width="8" height="8" rx="1.5" />
              <path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" />
            </svg>
            <span>复制路径 (⌘⇧G)</span>
          </button>
          <button
            type="button"
            className="fda-guide-chip-btn"
            onClick={() => void handleRevealInFinder()}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
            </svg>
            <span>访达显示</span>
          </button>
          <button
            type="button"
            className="fda-guide-chip-btn"
            onClick={() => void handleReopenSettings()}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="2.2" />
              <path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9L11 5M5 11l-1.1 1.1" />
            </svg>
            <span>重新打开设置</span>
          </button>
        </div>
        <div className="fda-guide-feedback-slot" aria-live="polite">
          {copyFeedback ? (
            <span
              className={`fda-guide-feedback${copyFeedback.isError ? ' fda-guide-feedback--error' : ''}`}
            >
              {copyFeedback.text}
            </span>
          ) : null}
        </div>
      </div>

      {isGranted ? (
        <div className="fda-guide-granted-card" role="status" aria-live="polite">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="6.2" />
            <path d="M5.2 8.2l1.9 1.9 3.8-4.1" />
          </svg>
          <span>已获得全盘访问权限，Velo 正在自动升级全盘索引</span>
        </div>
      ) : showAdhocTip ? (
        <aside className="fda-guide-tip-card" aria-label="旧版覆盖提示">
          <svg className="fda-guide-tip-icon" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="6.2" />
            <path d="M8 7.2v3.6M8 5.2h.01" />
          </svg>
          <p>若列表已有旧版 Velo（即使开关亮着），请先选中它点左下角「−」移除，再重新拖入。</p>
        </aside>
      ) : null}

      <div className="fda-guide-spacer" />

      {!isGranted ? (
        <div
          className={`fda-guide-status-line${relaunchError ? ' fda-guide-status-line--error' : ''}`}
          role="status"
          aria-live="polite"
        >
          {relaunchError ? (
            <span>{relaunchError}</span>
          ) : (
            <>
              <span className="fda-guide-live-dot" aria-hidden="true" />
              <span>授权后重启生效 · 正在静默检测权限状态</span>
            </>
          )}
        </div>
      ) : null}

      <footer className="fda-guide-footer">
        {isGranted ? (
          <>
            <button
              type="button"
              className="fda-guide-primary-btn fda-guide-primary-btn--granted"
              onClick={handleUserClose}
            >
              完成并关闭
            </button>
            <div className="fda-guide-auto-close-hint">
              {autoCloseCancelled ? '点击上方按钮即可关闭' : '稍后将自动关闭此窗口'}
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              className="fda-guide-primary-btn"
              onClick={() => void handleRelaunch()}
              disabled={isRelaunching}
            >
              {isRelaunching ? '正在重启 Velo…' : '我已开启，立即重启 Velo 生效'}
            </button>
            <button type="button" className="fda-guide-secondary-btn" onClick={handleUserClose}>
              稍后
            </button>
          </>
        )}
      </footer>
    </main>
  );
}

export default FdaGuideWindow;
