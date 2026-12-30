import React from 'react';
import type { SavedSearch } from '../types/velo';
import type { FrecencyRecord } from '../utils/frecency';
import { splitPath } from '../utils/path';
import { BUILTIN_SMART_PRESETS } from '../utils/veloQueryFilters';

export type QuickHomePanelProps = {
  recentFiles: readonly FrecencyRecord[];
  pinnedItems?: readonly { path: string; pinnedAt: number }[];
  quickScopes: readonly { id: string; label: string; path: string; kind: string }[];
  savedSearches: readonly SavedSearch[];
  scannedFiles: number;
  onOpenFile: (path: string) => void;
  onRevealInFinder: (path: string) => void;
  onScopeDirectory: (path: string) => void;
  onApplyPreset: (query: string, directoryQuery?: string) => void;
  onBrowseAllFiles: () => void;
  onTogglePin?: (path: string) => void;
  fullDiskAccessStatus?: 'granted' | 'denied';
  onOpenFullDiskAccessGuide?: (scopeLabel?: string) => void;
};

export function isFdaProtectedScope(scope: { kind: string; path: string }): boolean {
  const kind = scope.kind.toLowerCase();
  if (kind === 'wechat' || kind === 'wecom' || kind === 'feishu') {
    return true;
  }
  return scope.path.includes('/Library/Containers/');
}

function renderLockIcon(): React.JSX.Element {
  return (
    <svg className="velo-home-scope-pill__lock" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  );
}

const EXTENSIONLESS_FILE_NAMES = new Set([
  'Makefile',
  'Dockerfile',
  'LICENSE',
  'README',
  'Procfile',
  'Vagrantfile',
  'Gemfile',
  'Rakefile',
  'CMakeLists',
]);

function isLikelyDirectory(filePath: string, baseName: string): boolean {
  if (filePath.endsWith('/')) return true;
  if (!baseName) return false;
  if (baseName.startsWith('.')) return false;
  if (EXTENSIONLESS_FILE_NAMES.has(baseName)) return false;
  return !baseName.includes('.');
}

function renderItemIcon(isDir: boolean): React.JSX.Element {
  if (isDir) {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 2.5h4.8l3.2 3.2v7.8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" />
      <path d="M9 2.5v3.5h3.5" />
    </svg>
  );
}

function formatShortcutRange(start: number, count: number): string | null {
  if (count <= 0 || start > 9) return null;
  const end = Math.min(9, start + count - 1);
  return start === end ? `⌘${start} 直达` : `⌘${start}–⌘${end} 直达`;
}

function renderScopeIcon(kind: string): React.JSX.Element {
  switch (kind.toLowerCase()) {
    case 'desktop':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2" y="2.5" width="12" height="8.5" rx="1.5" />
          <path d="M5.5 13.5h5M8 11v2.5" />
        </svg>
      );
    case 'downloads':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.5v7.5M5 7.5l3 3 3-3M2.5 12.5h11" />
        </svg>
      );
    case 'documents':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4.5 2.5h4.8l3.2 3.2v7.8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" />
          <path d="M9 2.5v3.5h3.5M5.8 9h4.4M5.8 11.3h3" />
        </svg>
      );
    case 'wechat':
    case 'message':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3 4.5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v4.5a2 2 0 0 1-2 2H6.5L3.5 13.5V11A2 2 0 0 1 3 9.7V4.5z" />
        </svg>
      );
    case 'applications':
    case 'apps':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
        </svg>
      );
  }
}

export function QuickHomePanel({
  recentFiles,
  pinnedItems = [],
  quickScopes,
  savedSearches,
  scannedFiles,
  onOpenFile,
  onRevealInFinder,
  onScopeDirectory,
  onApplyPreset,
  onBrowseAllFiles,
  onTogglePin,
  fullDiskAccessStatus,
  onOpenFullDiskAccessGuide,
}: QuickHomePanelProps): React.JSX.Element {
  const visiblePinned = pinnedItems;
  const pinnedPathSet = new Set(pinnedItems.map((item) => item.path));
  const visibleRecent = recentFiles.filter((record) => !pinnedPathSet.has(record.path)).slice(0, 9);
  const hasAnyItem = visiblePinned.length > 0 || visibleRecent.length > 0;
  const pinnedShortcutCount = Math.min(visiblePinned.length, 9);
  const pinnedShortcutHint = formatShortcutRange(1, pinnedShortcutCount);
  const recentShortcutHint = formatShortcutRange(pinnedShortcutCount + 1, visibleRecent.length);

  return (
    <section className="velo-home" aria-label="快捷工作台">
      {quickScopes.length > 0 ? (
        <div className="velo-home__scopes" role="group" aria-label="常用目录">
          {quickScopes.map((scope) => {
            const needsFda =
              fullDiskAccessStatus === 'denied' && isFdaProtectedScope(scope);
            return (
              <button
                key={scope.id}
                type="button"
                className={`velo-home-scope-pill${
                  needsFda ? ' velo-home-scope-pill--needs-fda' : ''
                }`}
                onClick={() => {
                  if (needsFda && onOpenFullDiskAccessGuide) {
                    onOpenFullDiskAccessGuide(scope.label);
                    return;
                  }
                  onScopeDirectory(scope.path);
                }}
                title={
                  needsFda
                    ? `${scope.label}目录受 macOS 隐私保护，点击开启完全磁盘访问权限后即可极速检索`
                    : `限定在 ${scope.path} 中搜索`
                }
              >
                {renderScopeIcon(scope.kind)}
                <span>{scope.label}</span>
                {needsFda ? renderLockIcon() : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="velo-home__grid">
        <div className="velo-home__column">
          {!hasAnyItem ? (
            <>
              <header className="velo-home__section-header">
                <h2 className="velo-home__section-title">最近打开</h2>
              </header>
              <div className="velo-home__empty">
                <div className="velo-home__empty-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24">
                    <circle cx="11" cy="11" r="6.5" />
                    <path d="M16 16l4.5 4.5" />
                  </svg>
                </div>
                <p className="velo-home__empty-title">敲任意关键字或拼音如 ht 立即开搜</p>
                <p className="velo-home__empty-desc">
                  打开过的文件会自动记录在此，按使用频率与最近时间智能排序。
                </p>
              </div>
            </>
          ) : (
            <>
              {visiblePinned.length > 0 ? (
                <div className="velo-home__group">
                  <header className="velo-home__section-header">
                    <h2 className="velo-home__section-title">
                      <span className="velo-home__pinned-star" aria-hidden="true">
                        ★
                      </span>
                      置顶收藏
                    </h2>
                    {pinnedShortcutHint ? (
                      <span className="velo-home__section-meta">{pinnedShortcutHint}</span>
                    ) : null}
                  </header>
                  <ul className="velo-home__pinned-list">
                    {visiblePinned.map((item, index) => {
                      const { name, directory } = splitPath(item.path);
                      const isDir = isLikelyDirectory(item.path, name);
                      const shortcutNum = index + 1;
                      return (
                        <li key={item.path} className="velo-home__recent-item velo-home__item-row">
                          <button
                            type="button"
                            className="velo-home-recent-row"
                            onClick={() => onOpenFile(item.path)}
                            onContextMenu={(event) => {
                              event.preventDefault();
                              onRevealInFinder(item.path);
                            }}
                            title={`${item.path}（右键在访达中显示）`}
                          >
                            <span className="velo-home-recent-row__icon" aria-hidden="true">
                              {renderItemIcon(isDir)}
                            </span>
                            <span className="velo-home-recent-row__body">
                              <span className="velo-home-recent-row__name">{name || item.path}</span>
                              <span className="velo-home-recent-row__dir">{directory}</span>
                            </span>
                            {shortcutNum <= 9 ? (
                              <kbd className="velo-row-kbd">⌘{shortcutNum}</kbd>
                            ) : null}
                          </button>
                          {onTogglePin ? (
                            <button
                              type="button"
                              className="velo-home-pin-btn is-pinned"
                              title="取消置顶"
                              aria-label="取消置顶"
                              onClick={(event) => {
                                event.stopPropagation();
                                onTogglePin(item.path);
                              }}
                            >
                              <svg viewBox="0 0 16 16" aria-hidden="true">
                                <path d="M8 2.2l1.75 3.55 3.92.57-2.84 2.76.67 3.9L8 11.14 4.5 12.98l.67-3.9-2.84-2.76 3.92-.57L8 2.2z" />
                              </svg>
                            </button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}

              {visiblePinned.length > 0 && visibleRecent.length > 0 ? (
                <div className="velo-home__section-divider" aria-hidden="true" />
              ) : null}

              {visibleRecent.length > 0 ? (
                <div className="velo-home__group">
                  <header className="velo-home__section-header">
                    <h2 className="velo-home__section-title">最近打开</h2>
                    {recentShortcutHint ? (
                      <span className="velo-home__section-meta">{recentShortcutHint}</span>
                    ) : null}
                  </header>
                  <ul className="velo-home__recent-list">
                    {visibleRecent.map((record, index) => {
                      const { name, directory } = splitPath(record.path);
                      const isDir = isLikelyDirectory(record.path, name);
                      const shortcutNum = visiblePinned.length + index + 1;
                      return (
                        <li key={record.path} className="velo-home__recent-item velo-home__item-row">
                          <button
                            type="button"
                            className="velo-home-recent-row"
                            onClick={() => onOpenFile(record.path)}
                            onContextMenu={(event) => {
                              event.preventDefault();
                              onRevealInFinder(record.path);
                            }}
                            title={`${record.path}（右键在访达中显示）`}
                          >
                            <span className="velo-home-recent-row__icon" aria-hidden="true">
                              {renderItemIcon(isDir)}
                            </span>
                            <span className="velo-home-recent-row__body">
                              <span className="velo-home-recent-row__name">
                                {name || record.path}
                              </span>
                              <span className="velo-home-recent-row__dir">{directory}</span>
                            </span>
                            {shortcutNum <= 9 ? (
                              <kbd className="velo-row-kbd">⌘{shortcutNum}</kbd>
                            ) : null}
                          </button>
                          {onTogglePin ? (
                            <button
                              type="button"
                              className="velo-home-pin-btn"
                              title="置顶到首页"
                              aria-label="置顶到首页"
                              onClick={(event) => {
                                event.stopPropagation();
                                onTogglePin(record.path);
                              }}
                            >
                              <svg viewBox="0 0 16 16" aria-hidden="true">
                                <path d="M8 2.2l1.75 3.55 3.92.57-2.84 2.76.67 3.9L8 11.14 4.5 12.98l.67-3.9-2.84-2.76 3.92-.57L8 2.2z" />
                              </svg>
                            </button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </div>

        <div className="velo-home__column">
          <header className="velo-home__section-header">
            <h2 className="velo-home__section-title">智能预设</h2>
          </header>

          <div className="velo-home__preset-grid">
            {BUILTIN_SMART_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="velo-home-preset-card"
                onClick={() => onApplyPreset(preset.query, preset.directoryQuery)}
                title={preset.query}
              >
                <span className="velo-home-preset-card__name">{preset.name}</span>
                <code className="velo-home-preset-card__query">{preset.query}</code>
              </button>
            ))}
          </div>

          {savedSearches.length > 0 ? (
            <>
              <header className="velo-home__section-header velo-home__section-header--spaced">
                <h2 className="velo-home__section-title">已保存搜索</h2>
              </header>
              <div className="velo-home__saved-list">
                {savedSearches.map((saved) => (
                  <button
                    key={saved.id}
                    type="button"
                    className="velo-home-saved-pill"
                    onClick={() => onApplyPreset(saved.query, saved.directoryQuery)}
                    title={
                      saved.directoryQuery
                        ? `${saved.directoryQuery} · ${saved.query}`
                        : saved.query
                    }
                  >
                    <span className="velo-home-saved-pill__name">{saved.name}</span>
                    {saved.query ? (
                      <code className="velo-home-saved-pill__query">{saved.query}</code>
                    ) : null}
                  </button>
                ))}
              </div>
            </>
          ) : null}

          <div className="velo-home__footer">
            <button type="button" className="velo-home-browse-link" onClick={onBrowseAllFiles}>
              <span>浏览全部已索引文件</span>
              {scannedFiles > 0 ? (
                <span className="velo-home-browse-link__count velo-tabular">
                  {scannedFiles.toLocaleString()}
                </span>
              ) : null}
              <span aria-hidden="true">→</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
