import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EditorInfo, LayoutMode, SavedSearch, TrashResult, ViewMode } from '../types/velo';
import type { ThemePreference } from '../theme';
import { splitPath } from '../utils/path';
import { BUILTIN_SMART_PRESETS } from '../utils/veloQueryFilters';

export type CommandPaletteProps = {
  open: boolean;
  onClose: () => void;
  selectedPaths: readonly string[];
  editors?: readonly EditorInfo[];
  viewMode: ViewMode;
  layoutMode: LayoutMode;
  inspectorOpen: boolean;
  themePreference?: ThemePreference;
  savedSearches?: readonly SavedSearch[];
  currentQuery?: string;
  onOpenFiles?: (paths: readonly string[]) => void;
  onQuickLook?: (paths: readonly string[]) => void;
  onRevealInFinder?: (path: string) => void;
  onOpenInTerminal?: (dirPath: string) => void;
  onOpenInEditor?: (path: string, editorId: string) => void;
  onCopyFiles?: (paths: readonly string[]) => void;
  onCopyText?: (text: string) => Promise<boolean> | boolean | void;
  onCopyImage?: (path: string) => void;
  isPrimarySelectedPinned?: boolean;
  onTogglePin?: (path: string) => void;
  cleanModeEnabled?: boolean;
  onToggleCleanMode?: () => void;
  onTrashFiles?: (paths: readonly string[]) => Promise<TrashResult>;
  onTrashed?: (paths: string[]) => void;
  initialTrashConfirmPaths?: readonly string[] | null;
  onToggleLayoutMode: () => void;
  onToggleViewMode: () => void;
  onToggleInspector: () => void;
  onSetTheme?: (theme: ThemePreference) => void;
  onApplyPreset: (query: string, directoryQuery?: string) => void;
  onSaveCurrentSearch?: (name: string) => void;
  onRequestRescan: () => void;
  onOpenPreferences: () => void;
};

type CommandGroup = '文件操作' | '视图与模式' | '智能预设与索引';

type CommandItem = {
  id: string;
  group: CommandGroup;
  title: string;
  subtitle?: string;
  keywords: string;
  shortcut?: string;
  danger?: boolean;
  requiresConfirm?: boolean;
  icon: React.JSX.Element;
  run: () => void | Promise<void>;
};

const GROUP_ORDER: readonly CommandGroup[] = ['文件操作', '视图与模式', '智能预设与索引'];

function fuzzyScore(needleRaw: string, haystackRaw: string): number {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return 1;
  const haystack = haystackRaw.toLowerCase();

  const exactIdx = haystack.indexOf(needle);
  if (exactIdx === 0) return 1000;
  if (exactIdx > 0) return 700 - exactIdx;

  let score = 0;
  let hi = 0;
  let consecutive = 0;
  for (let ni = 0; ni < needle.length; ni += 1) {
    const ch = needle[ni];
    const found = haystack.indexOf(ch, hi);
    if (found === -1) return -1;
    consecutive = found === hi ? consecutive + 1 : 0;
    score += 10 + consecutive * 6 - Math.min(found - hi, 8);
    hi = found + 1;
  }
  return score;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|ico|icns|avif)$/i;

function isImagePath(filePath: string): boolean {
  return IMAGE_EXT_RE.test(filePath);
}

const ICONS = {
  open: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5" />
      <path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5" />
    </svg>
  ),
  eye: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  ),
  folder: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
    </svg>
  ),
  terminal: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 4.5L7 8l-3.5 3.5M8 11.5h4.5" />
    </svg>
  ),
  code: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />
    </svg>
  ),
  copy: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
      <path d="M10.5 5.5V4a1 1 0 0 0-1-1h-5.5a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h1.5" />
    </svg>
  ),
  trash: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 4.5h10M6.2 4.5V3.3a.8.8 0 0 1 .8-.8h2a.8.8 0 0 1 .8.8v1.2M4.5 4.5l.6 8a1.2 1.2 0 0 0 1.2 1.1h3.4a1.2 1.2 0 0 0 1.2-1.1l.6-8" />
    </svg>
  ),
  layout: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M2 6h12" />
    </svg>
  ),
  grid: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
    </svg>
  ),
  sidebar: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M10 2.5v11" />
    </svg>
  ),
  theme: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5" />
      <path d="M8 3v10a5 5 0 0 0 0-10z" fill="currentColor" opacity="0.28" />
    </svg>
  ),
  star: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2.5l1.6 3.3 3.6.5-2.6 2.5.6 3.6L8 10.7l-3.2 1.7.6-3.6-2.6-2.5 3.6-.5L8 2.5z" />
    </svg>
  ),
  refresh: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.8h-2.8" />
    </svg>
  ),
  settings: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1" />
    </svg>
  ),
  image: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.5" y="3" width="11" height="10" rx="1.8" />
      <circle cx="6" cy="6.4" r="1" />
      <path d="M13.5 10.5l-2.8-2.8-5.2 5.3" />
    </svg>
  ),
  shield: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2l5 2v4c0 3.2-2.2 5.3-5 6.2-2.8-.9-5-3-5-6.2V4l5-2z" />
      <path d="M5.7 8.1l1.6 1.6 3.2-3.3" />
    </svg>
  ),
};

export function CommandPalette({
  open,
  onClose,
  selectedPaths,
  editors = [],
  viewMode,
  layoutMode,
  inspectorOpen,
  themePreference,
  savedSearches = [],
  currentQuery = '',
  onOpenFiles,
  onQuickLook,
  onRevealInFinder,
  onOpenInTerminal,
  onOpenInEditor,
  onCopyFiles,
  onCopyText,
  onCopyImage,
  isPrimarySelectedPinned = false,
  onTogglePin,
  cleanModeEnabled = false,
  onToggleCleanMode,
  onTrashFiles,
  onTrashed,
  initialTrashConfirmPaths = null,
  onToggleLayoutMode,
  onToggleViewMode,
  onToggleInspector,
  onSetTheme,
  onApplyPreset,
  onSaveCurrentSearch,
  onRequestRescan,
  onOpenPreferences,
}: CommandPaletteProps): React.JSX.Element | null {
  const [search, setSearch] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [confirmTrashPaths, setConfirmTrashPaths] = useState<readonly string[] | null>(null);
  const [saveMode, setSaveMode] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!open) return;
    setSearch('');
    setActiveIndex(0);
    setConfirmTrashPaths(
      initialTrashConfirmPaths && initialTrashConfirmPaths.length > 0
        ? initialTrashConfirmPaths
        : null,
    );
    setSaveMode(false);
    setSaveName('');
    setBusy(false);
    setActionError(null);
    if (!initialTrashConfirmPaths || initialTrashConfirmPaths.length === 0) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [initialTrashConfirmPaths, open]);

  const commands = useMemo<CommandItem[]>(() => {
    const list: CommandItem[] = [];
    const primary = selectedPaths[0];
    const hasSelection = selectedPaths.length > 0 && Boolean(primary);

    if (hasSelection && primary) {
      const { name, directory } = splitPath(primary);
      const countLabel =
        selectedPaths.length > 1 ? `已选 ${selectedPaths.length} 项` : name || primary;

      if (onOpenFiles) {
        list.push({
          id: 'file-open',
          group: '文件操作',
          title: '打开',
          subtitle: countLabel,
          keywords: 'open launch 打开 运行',
          shortcut: '⏎',
          icon: ICONS.open,
          run: () => {
            onOpenFiles(selectedPaths);
            onClose();
          },
        });
      }

      if (onQuickLook) {
        list.push({
          id: 'file-quicklook',
          group: '文件操作',
          title: 'Quick Look 预览',
          subtitle: countLabel,
          keywords: 'quick look preview 预览 空格',
          shortcut: 'Space',
          icon: ICONS.eye,
          run: () => {
            onQuickLook(selectedPaths);
            onClose();
          },
        });
      }

      if (onRevealInFinder) {
        list.push({
          id: 'file-reveal',
          group: '文件操作',
          title: '在 Finder 中显示',
          subtitle: directory || primary,
          keywords: 'finder reveal show 访达 显示 位置',
          shortcut: '⌘⏎',
          icon: ICONS.folder,
          run: () => {
            onRevealInFinder(primary);
            onClose();
          },
        });
      }

      if (onOpenInTerminal) {
        list.push({
          id: 'file-terminal',
          group: '文件操作',
          title: '在终端打开所在目录',
          subtitle: directory || primary,
          keywords: 'terminal shell iterm warp 终端 命令行',
          icon: ICONS.terminal,
          run: () => {
            onOpenInTerminal(directory || primary);
            onClose();
          },
        });
      }

      if (onOpenInEditor) {
        for (const editor of editors.filter((e) => e.kind === 'editor')) {
          list.push({
            id: `file-editor-${editor.id}`,
            group: '文件操作',
            title: `用 ${editor.name} 打开`,
            subtitle: name || primary,
            keywords: `editor open ${editor.name} ${editor.id} 编辑器`,
            icon: ICONS.code,
            run: () => {
              onOpenInEditor(primary, editor.id);
              onClose();
            },
          });
        }
      }

      if (onCopyFiles) {
        list.push({
          id: 'file-copy-files',
          group: '文件操作',
          title: '复制文件',
          subtitle: countLabel,
          keywords: 'copy file 复制 文件',
          shortcut: '⌘C',
          icon: ICONS.copy,
          run: () => {
            onCopyFiles(selectedPaths);
            onClose();
          },
        });
      }

      if (onCopyText) {
        list.push({
          id: 'file-copy-path',
          group: '文件操作',
          title: '复制路径',
          subtitle: primary,
          keywords: 'copy path 路径',
          shortcut: '⌘⇧C',
          icon: ICONS.copy,
          run: () => {
            onCopyText(selectedPaths.join('\n'));
            onClose();
          },
        });

        list.push({
          id: 'file-copy-name',
          group: '文件操作',
          title: '复制文件名',
          subtitle: selectedPaths.map((p) => splitPath(p).name || p).join(', '),
          keywords: 'copy filename name 文件名',
          icon: ICONS.copy,
          run: () => {
            onCopyText(selectedPaths.map((p) => splitPath(p).name || p).join('\n'));
            onClose();
          },
        });
      }

      if (selectedPaths.length === 1 && isImagePath(primary) && onCopyImage) {
        list.push({
          id: 'file-copy-image',
          group: '文件操作',
          title: '复制图片本体（可直接粘贴到微信/飞书）',
          subtitle: name || primary,
          keywords: 'copy image picture clipboard wechat feishu 复制图片 微信 飞书',
          icon: ICONS.image,
          run: () => {
            onCopyImage(primary);
            onClose();
          },
        });
      }

      if (selectedPaths.length === 1 && onTogglePin) {
        list.push({
          id: 'file-toggle-pin',
          group: '文件操作',
          title: isPrimarySelectedPinned ? '取消首页置顶' : '置顶到首页',
          subtitle: name || primary,
          keywords: 'pin star unpin favorite 置顶 收藏 取消置顶',
          icon: ICONS.star,
          run: () => {
            onTogglePin(primary);
            onClose();
          },
        });
      }

      if (onTrashFiles) {
        list.push({
          id: 'file-trash',
          group: '文件操作',
          title: '移至废纸篓…',
          subtitle: countLabel,
          keywords: 'trash delete remove 废纸篓 删除 移除',
          danger: true,
          requiresConfirm: true,
          icon: ICONS.trash,
          run: () => {
            setActionError(null);
            setConfirmTrashPaths(selectedPaths);
          },
        });
      }
    }

    // View & Mode
    list.push({
      id: 'view-layout-mode',
      group: '视图与模式',
      title: '切换极速浮窗 / 完整工作台',
      subtitle:
        layoutMode === 'launcher'
          ? '当前：极速浮窗 · 点击展开完整工作台'
          : '当前：完整工作台 · 点击收起为极速浮窗',
      keywords: 'layout launcher spotlight workbench 极速浮窗 浮窗 工作台 模式',
      shortcut: '⌘⇧M',
      icon: ICONS.layout,
      run: () => {
        onToggleLayoutMode();
        onClose();
      },
    });

    if (onToggleCleanMode) {
      list.push({
        id: 'view-clean-mode',
        group: '视图与模式',
        title: `纯净降噪模式（当前：${cleanModeEnabled ? '开启' : '关闭'}）`,
        subtitle: cleanModeEnabled
          ? '点击显示全部系统与依赖缓存文件'
          : '点击自动隐藏 node_modules、.git 与缓存噪点',
        keywords: 'clean noise filter hide cache 降噪 纯净 隐藏缓存',
        icon: ICONS.shield,
        run: () => {
          onToggleCleanMode();
          onClose();
        },
      });
    }

    list.push({
      id: 'view-toggle-grid',
      group: '视图与模式',
      title:
        viewMode === 'list'
          ? '切换为网格缩略图视图'
          : viewMode === 'grid'
            ? '切换为按 Git 项目聚合视图'
            : '切换为列表视图',
      keywords: 'view list grid projects git thumbnail 视图 列表 网格 项目 聚合',
      icon: ICONS.grid,
      run: () => {
        onToggleViewMode();
        onClose();
      },
    });

    list.push({
      id: 'view-toggle-inspector',
      group: '视图与模式',
      title: inspectorOpen ? '隐藏右侧预览面板' : '显示右侧预览面板',
      keywords: 'inspector preview sidebar 预览 侧栏 检查器',
      shortcut: '⌘I',
      icon: ICONS.sidebar,
      run: () => {
        onToggleInspector();
        onClose();
      },
    });

    if (onSetTheme) {
      const themeOptions: { id: ThemePreference; label: string }[] = [
        { id: 'light', label: '切换浅色外观' },
        { id: 'dark', label: '切换深色外观' },
        { id: 'system', label: '外观跟随系统' },
      ];
      for (const opt of themeOptions) {
        list.push({
          id: `view-theme-${opt.id}`,
          group: '视图与模式',
          title: opt.label,
          subtitle: themePreference === opt.id ? '当前启用' : undefined,
          keywords: `theme appearance ${opt.id} 主题 外观 浅色 深色 系统`,
          icon: ICONS.theme,
          run: () => {
            onSetTheme(opt.id);
            onClose();
          },
        });
      }
    }

    // Presets & Index
    for (const preset of [...BUILTIN_SMART_PRESETS, ...savedSearches]) {
      list.push({
        id: `preset-${preset.id}`,
        group: '智能预设与索引',
        title: preset.name,
        subtitle: preset.query,
        keywords: `preset saved search ${preset.name} ${preset.query} 预设 保存`,
        icon: ICONS.star,
        run: () => {
          onApplyPreset(preset.query, preset.directoryQuery);
          onClose();
        },
      });
    }

    if (onSaveCurrentSearch && currentQuery.trim()) {
      list.push({
        id: 'index-save-current',
        group: '智能预设与索引',
        title: '保存当前搜索',
        subtitle: currentQuery,
        keywords: 'save search preset 保存 当前 搜索',
        icon: ICONS.star,
        run: () => {
          setSaveMode(true);
          setSaveName('');
        },
      });
    }

    list.push({
      id: 'index-rescan',
      group: '智能预设与索引',
      title: '重新扫描索引',
      keywords: 'rescan rebuild index 重新扫描 索引 刷新',
      icon: ICONS.refresh,
      run: () => {
        onRequestRescan();
        onClose();
      },
    });

    list.push({
      id: 'index-preferences',
      group: '智能预设与索引',
      title: '打开偏好设置',
      keywords: 'preferences settings 设置 偏好',
      shortcut: '⌘,',
      icon: ICONS.settings,
      run: () => {
        onOpenPreferences();
        onClose();
      },
    });

    return list;
  }, [
    cleanModeEnabled,
    currentQuery,
    editors,
    inspectorOpen,
    isPrimarySelectedPinned,
    layoutMode,
    onApplyPreset,
    onClose,
    onCopyFiles,
    onCopyImage,
    onCopyText,
    onOpenFiles,
    onOpenInEditor,
    onOpenInTerminal,
    onOpenPreferences,
    onQuickLook,
    onRequestRescan,
    onRevealInFinder,
    onSaveCurrentSearch,
    onSetTheme,
    onToggleCleanMode,
    onToggleInspector,
    onToggleLayoutMode,
    onTogglePin,
    onToggleViewMode,
    onTrashFiles,
    savedSearches,
    selectedPaths,
    themePreference,
    viewMode,
  ]);

  const filtered = useMemo(() => {
    const trimmed = search.trim();
    if (!trimmed) return commands;
    return commands
      .map((cmd) => ({
        cmd,
        score: fuzzyScore(trimmed, `${cmd.title} ${cmd.subtitle ?? ''} ${cmd.keywords}`),
      }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.cmd);
  }, [commands, search]);

  const grouped = useMemo(() => {
    const map = new Map<CommandGroup, CommandItem[]>();
    for (const group of GROUP_ORDER) {
      map.set(group, []);
    }
    for (const cmd of filtered) {
      map.get(cmd.group)?.push(cmd);
    }
    return GROUP_ORDER.map((group) => ({ group, items: map.get(group) ?? [] })).filter(
      (section) => section.items.length > 0,
    );
  }, [filtered]);

  const flatItems = useMemo(() => grouped.flatMap((section) => section.items), [grouped]);

  useEffect(() => {
    setActiveIndex(0);
  }, [search]);

  useEffect(() => {
    const el = itemRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex]);

  const handleConfirmTrash = useCallback(async () => {
    if (!confirmTrashPaths || !onTrashFiles || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await onTrashFiles(confirmTrashPaths);
      if (result.trashed.length > 0) {
        onTrashed?.(result.trashed);
      }
      if (result.failed.length > 0) {
        const failedLines = result.failed.map(
          (item) => `• ${item.path}：${item.error || '移至废纸篓失败'}`,
        );
        const header =
          result.trashed.length > 0
            ? `已移除 ${result.trashed.length} 项，以下 ${result.failed.length} 项失败（可仅重试失败项）：`
            : `以下 ${result.failed.length} 项移至废纸篓失败：`;
        setActionError(`${header}\n${failedLines.join('\n')}`);
        setConfirmTrashPaths(result.failed.map((item) => item.path));
        setBusy(false);
        return;
      }
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }, [busy, confirmTrashPaths, onClose, onTrashFiles, onTrashed]);

  const handleSaveSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = saveName.trim();
      if (!trimmed || !onSaveCurrentSearch) return;
      onSaveCurrentSearch(trimmed);
      onClose();
    },
    [onClose, onSaveCurrentSearch, saveName],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.nativeEvent?.isComposing || event.keyCode === 229) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (confirmTrashPaths) {
          if (initialTrashConfirmPaths && initialTrashConfirmPaths.length > 0) {
            onClose();
            return;
          }
          setConfirmTrashPaths(null);
          setActionError(null);
          return;
        }
        if (saveMode) {
          setSaveMode(false);
          return;
        }
        onClose();
        return;
      }

      if (confirmTrashPaths || saveMode) return;

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (flatItems.length === 0) return;
        setActiveIndex((prev) => (prev + 1) % flatItems.length);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (flatItems.length === 0) return;
        setActiveIndex((prev) => (prev - 1 + flatItems.length) % flatItems.length);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const target = flatItems[activeIndex];
        if (target) {
          void target.run();
        }
      }
    },
    [activeIndex, confirmTrashPaths, flatItems, initialTrashConfirmPaths, onClose, saveMode],
  );

  if (!open) return null;

  let runningIndex = 0;

  return (
    <div
      className="velo-palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="velo-palette">
        {confirmTrashPaths ? (
          <div className="velo-palette__confirm">
            <div className="velo-palette__confirm-icon">{ICONS.trash}</div>
            <h3 className="velo-palette__confirm-title">
              将 {confirmTrashPaths.length} 个项目移至废纸篓？
            </h3>
            <p className="velo-palette__confirm-desc">
              {confirmTrashPaths.length === 1
                ? confirmTrashPaths[0]
                : `包括 ${splitPath(confirmTrashPaths[0]).name} 等 ${confirmTrashPaths.length} 项`}
            </p>
            {actionError ? (
              <div className="velo-inline-error" role="alert" style={{ whiteSpace: 'pre-wrap' }}>
                {actionError}
              </div>
            ) : null}
            <div className="velo-palette__confirm-actions">
              <button
                type="button"
                className="velo-btn velo-btn--secondary"
                disabled={busy}
                onClick={() => {
                  if (initialTrashConfirmPaths && initialTrashConfirmPaths.length > 0) {
                    onClose();
                  } else {
                    setConfirmTrashPaths(null);
                    setActionError(null);
                  }
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="velo-btn velo-btn--danger"
                disabled={busy}
                autoFocus
                onClick={() => void handleConfirmTrash()}
              >
                {busy ? '正在移动…' : '确认移至废纸篓'}
              </button>
            </div>
          </div>
        ) : saveMode ? (
          <form className="velo-palette__save" onSubmit={handleSaveSubmit}>
            <div className="velo-palette__save-title">保存当前搜索为预设</div>
            <code className="velo-palette__save-query">{currentQuery}</code>
            <input
              type="text"
              className="velo-palette__save-input"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder="输入预设名称，例如：项目大文件"
              autoFocus
            />
            <div className="velo-palette__confirm-actions">
              <button
                type="button"
                className="velo-btn velo-btn--secondary"
                onClick={() => setSaveMode(false)}
              >
                返回
              </button>
              <button
                type="submit"
                className="velo-btn velo-btn--primary"
                disabled={!saveName.trim()}
              >
                保存预设
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="velo-palette__search">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="7" cy="7" r="4.5" />
                <path d="M10.5 10.5L13.5 13.5" />
              </svg>
              <input
                ref={inputRef}
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="输入命令、文件操作或搜索预设…"
                aria-label="搜索命令"
                spellCheck={false}
                autoComplete="off"
              />
              <kbd className="velo-palette__esc">ESC</kbd>
            </div>

            <div className="velo-palette__list" role="listbox">
              {grouped.length === 0 ? (
                <div className="velo-palette__empty">没有找到与 “{search}” 匹配的命令</div>
              ) : (
                grouped.map((section) => (
                  <div key={section.group} className="velo-palette__group">
                    <div className="velo-palette__group-title">{section.group}</div>
                    {section.items.map((item) => {
                      const idx = runningIndex;
                      runningIndex += 1;
                      const isActive = idx === activeIndex;
                      return (
                        <button
                          key={item.id}
                          ref={(el) => {
                            itemRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          className={`velo-palette__item${isActive ? ' is-active' : ''}${
                            item.danger ? ' is-danger' : ''
                          }`}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => void item.run()}
                        >
                          <span className="velo-palette__item-icon">{item.icon}</span>
                          <span className="velo-palette__item-body">
                            <span className="velo-palette__item-title">{item.title}</span>
                            {item.subtitle ? (
                              <span className="velo-palette__item-subtitle">{item.subtitle}</span>
                            ) : null}
                          </span>
                          {item.shortcut ? (
                            <kbd className="velo-palette__shortcut">{item.shortcut}</kbd>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            <div className="velo-palette__footer">
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> 导航
              </span>
              <span>
                <kbd>⏎</kbd> 执行
              </span>
              <span>
                <kbd>Esc</kbd> 关闭
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
