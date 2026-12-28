import React from 'react';
import type { SavedSearch } from '../types/velo';
import type { FrecencyRecord } from '../utils/frecency';
import { splitPath } from '../utils/path';
import { BUILTIN_SMART_PRESETS } from '../utils/veloQueryFilters';

export type QuickHomePanelProps = {
  recentFiles: readonly FrecencyRecord[];
  quickScopes: readonly { id: string; label: string; path: string; kind: string }[];
  savedSearches: readonly SavedSearch[];
  scannedFiles: number;
  onOpenFile: (path: string) => void;
  onRevealInFinder: (path: string) => void;
  onScopeDirectory: (path: string) => void;
  onApplyPreset: (query: string, directoryQuery?: string) => void;
  onBrowseAllFiles: () => void;
};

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
  quickScopes,
  savedSearches,
  scannedFiles,
  onOpenFile,
  onRevealInFinder,
  onScopeDirectory,
  onApplyPreset,
  onBrowseAllFiles,
}: QuickHomePanelProps): React.JSX.Element {
  const visibleRecent = recentFiles.slice(0, 9);

  return (
    <section className="velo-home" aria-label="快捷工作台">
      {quickScopes.length > 0 ? (
        <div className="velo-home__scopes" role="group" aria-label="常用目录">
          {quickScopes.map((scope) => (
            <button
              key={scope.id}
              type="button"
              className="velo-home-scope-pill"
              onClick={() => onScopeDirectory(scope.path)}
              title={`限定在 ${scope.path} 中搜索`}
            >
              {renderScopeIcon(scope.kind)}
              <span>{scope.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="velo-home__grid">
        <div className="velo-home__column">
          <header className="velo-home__section-header">
            <h2 className="velo-home__section-title">最近打开</h2>
            {visibleRecent.length > 0 ? (
              <span className="velo-home__section-meta">
                {visibleRecent.length === 1 ? '⌘1 直达' : `⌘1–⌘${visibleRecent.length} 直达`}
              </span>
            ) : null}
          </header>

          {visibleRecent.length === 0 ? (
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
          ) : (
            <ul className="velo-home__recent-list">
              {visibleRecent.map((record, index) => {
                const { name, directory } = splitPath(record.path);
                return (
                  <li key={record.path} className="velo-home__recent-item">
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
                        <svg viewBox="0 0 16 16">
                          <path d="M4.5 2.5h4.8l3.2 3.2v7.8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" />
                          <path d="M9 2.5v3.5h3.5" />
                        </svg>
                      </span>
                      <span className="velo-home-recent-row__body">
                        <span className="velo-home-recent-row__name">{name || record.path}</span>
                        <span className="velo-home-recent-row__dir">{directory}</span>
                      </span>
                      <kbd className="velo-row-kbd">⌘{index + 1}</kbd>
                    </button>
                  </li>
                );
              })}
            </ul>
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
