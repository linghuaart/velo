import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DatePreset,
  FilterCategory,
  LayoutMode,
  SavedSearch,
  SizePreset,
  ViewMode,
} from '../types/velo';
import {
  applyCategoryFilter,
  applyDateFilter,
  applySizeFilter,
  BUILTIN_SMART_PRESETS,
  clearManagedFilters,
  detectActiveFilters,
  normalizeDirectoryScopeForCompare,
} from '../utils/veloQueryFilters';

export type VeloFilterBarProps = {
  query: string;
  directoryQuery?: string;
  layoutMode: LayoutMode;
  viewMode: ViewMode;
  inspectorOpen: boolean;
  savedSearches: readonly SavedSearch[];
  quickScopes?: readonly { id: string; label: string; path: string; kind: string }[];
  onScopeDirectory?: (path: string) => void;
  onApplyQuery: (nextQuery: string, options?: { directoryQuery?: string }) => void;
  onSaveSearch: (name: string) => void;
  onDeleteSavedSearch: (id: string) => void;
  onViewModeChange: (mode: ViewMode) => void;
  onToggleInspector: () => void;
  onToggleLayoutMode: () => void;
  onOpenCommandPalette: () => void;
  cleanModeEnabled?: boolean;
  noiseHiddenCount?: number;
  onToggleCleanMode?: () => void;
};

type CategoryOption = {
  id: FilterCategory;
  label: string;
};

const CATEGORIES: readonly CategoryOption[] = [
  { id: 'all', label: '全部' },
  { id: 'folder', label: '文件夹' },
  { id: 'doc', label: '文档' },
  { id: 'image', label: '图片' },
  { id: 'video', label: '视频' },
  { id: 'audio', label: '音频' },
  { id: 'code', label: '代码' },
];

const SIZE_OPTIONS: readonly { id: SizePreset; label: string }[] = [
  { id: 'any', label: '不限大小' },
  { id: '10mb', label: '> 10 MB' },
  { id: '100mb', label: '> 100 MB' },
  { id: '1gb', label: '> 1 GB' },
];

const DATE_OPTIONS: readonly { id: DatePreset; label: string }[] = [
  { id: 'any', label: '不限时间' },
  { id: 'today', label: '今天' },
  { id: 'week', label: '近 7 天' },
  { id: 'month', label: '近 30 天' },
];

type OpenMenu = 'size' | 'date' | 'scope' | 'presets' | null;

export function VeloFilterBar({
  query,
  directoryQuery,
  layoutMode,
  viewMode,
  inspectorOpen,
  savedSearches,
  quickScopes,
  onScopeDirectory,
  onApplyQuery,
  onSaveSearch,
  onDeleteSavedSearch,
  onViewModeChange,
  onToggleInspector,
  onToggleLayoutMode,
  onOpenCommandPalette,
  cleanModeEnabled = false,
  noiseHiddenCount = 0,
  onToggleCleanMode,
}: VeloFilterBarProps): React.JSX.Element {
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [saveName, setSaveName] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const saveInputRef = useRef<HTMLInputElement | null>(null);

  const activeFilters = useMemo(() => detectActiveFilters(query), [query]);
  const hasAnyFilter =
    activeFilters.category !== 'all' || activeFilters.size !== 'any' || activeFilters.date !== 'any';

  useEffect(() => {
    if (!openMenu) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenMenu(null);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    if (openMenu === 'presets') {
      requestAnimationFrame(() => saveInputRef.current?.focus());
    }
  }, [openMenu]);

  const handleSaveSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = saveName.trim();
    if (!trimmed) {
      setSaveError('请输入搜索名称');
      return;
    }
    if (!query.trim() && !directoryQuery?.trim()) {
      setSaveError('当前搜索条件为空');
      return;
    }
    onSaveSearch(trimmed);
    setSaveName('');
    setSaveError(null);
  };

  if (layoutMode === 'launcher') {
    return (
      <div className="velo-filterbar velo-filterbar--launcher" ref={rootRef}>
        <button
          type="button"
          className="velo-compact-expand"
          onClick={onToggleLayoutMode}
          title="展开完整工作台 (⌘⇧M)"
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.5 5.5L8 11l5.5-5.5" />
          </svg>
          <span>展开工作台</span>
          {hasAnyFilter ? <span className="velo-dot-indicator" aria-label="已启用筛选" /> : null}
        </button>
        <div className="velo-filterbar__compact-actions">
          {onToggleCleanMode ? (
            <button
              type="button"
              className={`velo-clean-toggle${cleanModeEnabled ? ' is-active' : ''}`}
              aria-pressed={Boolean(cleanModeEnabled)}
              onClick={onToggleCleanMode}
              title={
                cleanModeEnabled
                  ? noiseHiddenCount > 0
                    ? `已自动隐藏 ${noiseHiddenCount} 个依赖与缓存噪点文件，点击显示全部`
                    : '纯净降噪已开启（自动隐藏依赖与缓存噪点），点击显示全部'
                  : '纯净降噪已关闭（显示全部系统与依赖文件），点击开启'
              }
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2l5 2v4c0 3.2-2.2 5.3-5 6.2-2.8-.9-5-3-5-6.2V4l5-2z" />
                {cleanModeEnabled ? <path d="M5.7 8.1l1.6 1.6 3.2-3.3" /> : null}
              </svg>
              <span>降噪</span>
              {cleanModeEnabled && noiseHiddenCount > 0 ? (
                <span className="velo-clean-toggle__badge velo-tabular">
                  -{noiseHiddenCount > 999 ? '999+' : noiseHiddenCount}
                </span>
              ) : null}
            </button>
          ) : null}
          <button
            type="button"
            className="velo-tool-btn velo-tool-btn--cmd"
            onClick={onOpenCommandPalette}
            title="命令面板 (⌘K)"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5" />
              <path d="M10.5 10.5L13.5 13.5" />
            </svg>
            <kbd>⌘K</kbd>
          </button>
        </div>
      </div>
    );
  }

  const sizeLabel = SIZE_OPTIONS.find((item) => item.id === activeFilters.size)?.label ?? '大小';
  const dateLabel = DATE_OPTIONS.find((item) => item.id === activeFilters.date)?.label ?? '时间';
  const normalizedDirectoryQuery = normalizeDirectoryScopeForCompare(directoryQuery);
  const activeScope = quickScopes?.find(
    (item) =>
      normalizedDirectoryQuery.length > 0 &&
      normalizeDirectoryScopeForCompare(item.path) === normalizedDirectoryQuery,
  );

  const handleSelectScope = (scopePath: string) => {
    if (onScopeDirectory) {
      onScopeDirectory(scopePath);
    } else {
      onApplyQuery(query, { directoryQuery: scopePath });
    }
    setOpenMenu(null);
  };

  return (
    <div className="velo-filterbar" ref={rootRef} role="toolbar" aria-label="搜索筛选与视图控制">
      <div className="velo-filterbar__group velo-filterbar__categories" role="group" aria-label="文件分类">
        {CATEGORIES.map((category) => {
          const isActive = activeFilters.category === category.id;
          return (
            <button
              key={category.id}
              type="button"
              className={`velo-pill${isActive ? ' is-active' : ''}`}
              aria-pressed={isActive}
              onClick={() => onApplyQuery(applyCategoryFilter(query, category.id))}
            >
              {category.label}
            </button>
          );
        })}
      </div>

      <span className="velo-filterbar__divider" aria-hidden="true" />

      <div className="velo-filterbar__group velo-filterbar__facets">
        <div className="velo-dropdown">
          <button
            type="button"
            className={`velo-facet-btn${activeFilters.size !== 'any' ? ' is-active' : ''}`}
            aria-expanded={openMenu === 'size'}
            aria-haspopup="menu"
            onClick={() => setOpenMenu((prev) => (prev === 'size' ? null : 'size'))}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 11.5h11M2.5 8h7.5M2.5 4.5h4.5" />
            </svg>
            <span>{activeFilters.size === 'any' ? '大小' : sizeLabel}</span>
            <svg className="velo-chevron" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2.5 4.5L6 8l3.5-3.5" />
            </svg>
          </button>
          {openMenu === 'size' ? (
            <div className="velo-menu" role="menu">
              {SIZE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={activeFilters.size === opt.id}
                  className={`velo-menu__item${activeFilters.size === opt.id ? ' is-selected' : ''}`}
                  onClick={() => {
                    onApplyQuery(applySizeFilter(query, opt.id));
                    setOpenMenu(null);
                  }}
                >
                  <span>{opt.label}</span>
                  {activeFilters.size === opt.id ? (
                    <svg className="velo-menu__check" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M3.5 8.5l3 3 6-7" />
                    </svg>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="velo-dropdown">
          <button
            type="button"
            className={`velo-facet-btn${activeFilters.date !== 'any' ? ' is-active' : ''}`}
            aria-expanded={openMenu === 'date'}
            aria-haspopup="menu"
            onClick={() => setOpenMenu((prev) => (prev === 'date' ? null : 'date'))}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2.5" y="3.5" width="11" height="10" rx="2" />
              <path d="M2.5 6.5h11M5.5 2v2.5M10.5 2v2.5" />
            </svg>
            <span>{activeFilters.date === 'any' ? '时间' : dateLabel}</span>
            <svg className="velo-chevron" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M2.5 4.5L6 8l3.5-3.5" />
            </svg>
          </button>
          {openMenu === 'date' ? (
            <div className="velo-menu" role="menu">
              {DATE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={activeFilters.date === opt.id}
                  className={`velo-menu__item${activeFilters.date === opt.id ? ' is-selected' : ''}`}
                  onClick={() => {
                    onApplyQuery(applyDateFilter(query, opt.id));
                    setOpenMenu(null);
                  }}
                >
                  <span>{opt.label}</span>
                  {activeFilters.date === opt.id ? (
                    <svg className="velo-menu__check" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M3.5 8.5l3 3 6-7" />
                    </svg>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {quickScopes && quickScopes.length > 0 ? (
          <div className="velo-dropdown">
            <button
              type="button"
              className={`velo-facet-btn${activeScope ? ' is-active' : ''}`}
              aria-expanded={openMenu === 'scope'}
              aria-haspopup="menu"
              title="目录直达"
              onClick={() => setOpenMenu((prev) => (prev === 'scope' ? null : 'scope'))}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
              </svg>
              <span>{activeScope ? activeScope.label : '位置'}</span>
              <svg className="velo-chevron" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5L6 8l3.5-3.5" />
              </svg>
            </button>
            {openMenu === 'scope' ? (
              <div className="velo-menu" role="menu" aria-label="目录直达">
                {directoryQuery ? (
                  <>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={false}
                      className="velo-menu__item"
                      onClick={() => handleSelectScope('')}
                    >
                      <span>全部位置</span>
                    </button>
                    <div className="velo-menu__separator" />
                  </>
                ) : null}
                {quickScopes.map((scope) => {
                  const isCurrent =
                    normalizedDirectoryQuery.length > 0 &&
                    normalizeDirectoryScopeForCompare(scope.path) === normalizedDirectoryQuery;
                  return (
                    <button
                      key={scope.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isCurrent}
                      className={`velo-menu__item${isCurrent ? ' is-selected' : ''}`}
                      title={scope.path}
                      onClick={() => handleSelectScope(scope.path)}
                    >
                      <span>{scope.label}</span>
                      {isCurrent ? (
                        <svg className="velo-menu__check" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M3.5 8.5l3 3 6-7" />
                        </svg>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="velo-dropdown">
          <button
            type="button"
            className={`velo-facet-btn${openMenu === 'presets' ? ' is-open' : ''}`}
            aria-expanded={openMenu === 'presets'}
            aria-haspopup="dialog"
            onClick={() => {
              setSaveError(null);
              setOpenMenu((prev) => (prev === 'presets' ? null : 'presets'));
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.5l1.6 3.3 3.6.5-2.6 2.5.6 3.6L8 10.7l-3.2 1.7.6-3.6-2.6-2.5 3.6-.5L8 2.5z" />
            </svg>
            <span>智能预设</span>
          </button>
          {openMenu === 'presets' ? (
            <div className="velo-menu velo-menu--presets" role="dialog" aria-label="智能预设与已保存搜索">
              <div className="velo-menu__section-label">内置预设</div>
              <div className="velo-preset-grid">
                {BUILTIN_SMART_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="velo-preset-chip"
                    onClick={() => {
                      onApplyQuery(preset.query, { directoryQuery: preset.directoryQuery });
                      setOpenMenu(null);
                    }}
                    title={preset.query}
                  >
                    <span className="velo-preset-chip__name">{preset.name}</span>
                    <code className="velo-preset-chip__query">{preset.query}</code>
                  </button>
                ))}
              </div>

              {savedSearches.length > 0 ? (
                <>
                  <div className="velo-menu__separator" />
                  <div className="velo-menu__section-label">已保存搜索</div>
                  <div className="velo-saved-list">
                    {savedSearches.map((saved) => (
                      <div key={saved.id} className="velo-saved-row">
                        <button
                          type="button"
                          className="velo-saved-row__btn"
                          onClick={() => {
                            onApplyQuery(saved.query, { directoryQuery: saved.directoryQuery });
                            setOpenMenu(null);
                          }}
                          title={
                            saved.directoryQuery
                              ? `${saved.directoryQuery} · ${saved.query}`
                              : saved.query
                          }
                        >
                          <span className="velo-saved-row__name">{saved.name}</span>
                          <code className="velo-saved-row__query">{saved.query || '(全部)'}</code>
                        </button>
                        <button
                          type="button"
                          className="velo-saved-row__delete"
                          onClick={() => onDeleteSavedSearch(saved.id)}
                          aria-label={`删除 ${saved.name}`}
                          title="删除"
                        >
                          <svg viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                          </svg>
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}

              <div className="velo-menu__separator" />
              <form className="velo-save-form" onSubmit={handleSaveSubmit}>
                <input
                  ref={saveInputRef}
                  type="text"
                  className="velo-save-form__input"
                  value={saveName}
                  onChange={(e) => {
                    setSaveName(e.target.value);
                    if (saveError) setSaveError(null);
                  }}
                  placeholder="保存当前搜索为预设…"
                  aria-label="保存当前搜索名称"
                />
                <button type="submit" className="velo-save-form__btn">
                  保存
                </button>
              </form>
              {saveError ? <div className="velo-save-form__error">{saveError}</div> : null}
            </div>
          ) : null}
        </div>

        {hasAnyFilter ? (
          <button
            type="button"
            className="velo-clear-filters-btn"
            onClick={() => onApplyQuery(clearManagedFilters(query))}
            title="清除分类、大小和时间筛选"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
            </svg>
            <span>重置</span>
          </button>
        ) : null}
      </div>

      <div className="velo-filterbar__spacer" />

      <div className="velo-filterbar__group velo-filterbar__controls">
        <div className="velo-segmented" role="group" aria-label="视图模式">
          <button
            type="button"
            className={`velo-segmented__btn${viewMode === 'list' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'list'}
            title="列表视图"
            aria-label="列表视图"
            onClick={() => onViewModeChange('list')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 4.5h10M3 8h10M3 11.5h10" />
            </svg>
          </button>
          <button
            type="button"
            className={`velo-segmented__btn${viewMode === 'grid' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'grid'}
            title="网格缩略图视图"
            aria-label="网格视图"
            onClick={() => onViewModeChange('grid')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
              <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
              <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
              <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
            </svg>
          </button>
          <button
            type="button"
            className={`velo-segmented__btn${viewMode === 'projects' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'projects'}
            title="按 Git 项目聚合视图"
            aria-label="项目分组视图"
            onClick={() => onViewModeChange('projects')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="4.5" cy="3.5" r="1.5" />
              <circle cx="4.5" cy="12.5" r="1.5" />
              <circle cx="11.5" cy="5.5" r="1.5" />
              <path d="M4.5 5v6M11.5 7v1.5a2 2 0 0 1-2 2H6" />
            </svg>
          </button>
        </div>

        {onToggleCleanMode ? (
          <button
            type="button"
            className={`velo-clean-toggle${cleanModeEnabled ? ' is-active' : ''}`}
            aria-pressed={Boolean(cleanModeEnabled)}
            onClick={onToggleCleanMode}
            title={
              cleanModeEnabled
                ? noiseHiddenCount > 0
                  ? `已自动隐藏 ${noiseHiddenCount} 个依赖与缓存噪点文件，点击显示全部`
                  : '纯净降噪已开启（自动隐藏依赖与缓存噪点），点击显示全部'
                : '纯净降噪已关闭（显示全部系统与依赖文件），点击开启'
            }
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2l5 2v4c0 3.2-2.2 5.3-5 6.2-2.8-.9-5-3-5-6.2V4l5-2z" />
              {cleanModeEnabled ? <path d="M5.7 8.1l1.6 1.6 3.2-3.3" /> : null}
            </svg>
            <span>降噪</span>
            {cleanModeEnabled && noiseHiddenCount > 0 ? (
              <span className="velo-clean-toggle__badge velo-tabular">
                -{noiseHiddenCount > 999 ? '999+' : noiseHiddenCount}
              </span>
            ) : null}
          </button>
        ) : null}

        <button
          type="button"
          className={`velo-tool-btn${inspectorOpen ? ' is-active' : ''}`}
          aria-pressed={inspectorOpen}
          title="预览检查器 (⌘I)"
          aria-label="切换预览检查器"
          onClick={onToggleInspector}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2" y="2.5" width="12" height="11" rx="2" />
            <path d="M10 2.5v11" />
          </svg>
        </button>

        <button
          type="button"
          className="velo-tool-btn"
          title="切换极速浮窗模式 (⌘⇧M)"
          aria-label="切换极速浮窗模式"
          onClick={onToggleLayoutMode}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2" y="3.5" width="12" height="9" rx="2" />
            <path d="M5 7h6M5 9.5h3.5" />
          </svg>
        </button>

        <button
          type="button"
          className="velo-tool-btn velo-tool-btn--cmd"
          title="命令面板 (⌘K)"
          aria-label="打开命令面板"
          onClick={onOpenCommandPalette}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5L13.5 13.5" />
          </svg>
          <kbd>⌘K</kbd>
        </button>
      </div>
    </div>
  );
}
