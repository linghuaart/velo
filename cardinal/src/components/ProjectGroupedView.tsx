import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { SearchResultItem } from '../types/search';
import type { ResolvedProjectInfo } from '../types/velo';
import { detectProjectBadge } from '../utils/projectBadge';
import { formatTimestamp } from '../utils/format';
import { hasModifierKey } from '../utils/keyboard';
import { splitPath } from '../utils/path';
import { formatBytes } from '../utils/veloQueryFilters';

export type ProjectGroupedViewProps = {
  items: readonly SearchResultItem[];
  projectMap: Readonly<Record<string, ResolvedProjectInfo>>;
  selectedIndices: ReadonlySet<number>;
  onSelect: (
    rowIndex: number,
    options: { isShift: boolean; isMeta: boolean; isCtrl: boolean },
  ) => void;
  onOpen: (path: string) => void;
  onContextMenu?: (
    event: ReactMouseEvent<HTMLDivElement>,
    path: string,
    rowIndex: number,
  ) => void;
  onScopeDirectory?: (path: string) => void;
  onOpenInTerminal?: (path: string) => void;
  onCopyPaths?: (paths: readonly string[]) => void;
  onVisibleQuickOpenPathsChange?: (paths: readonly string[]) => void;
};

type IndexedItem = {
  item: SearchResultItem;
  rowIndex: number;
};

type ProjectGroup = {
  key: string;
  projectName: string;
  repoRoot: string | null;
  gitBranch: string | null;
  isGitRepo: boolean;
  isWorktree: boolean;
  isOther: boolean;
  sourceEntries: IndexedItem[];
  artifactEntries: IndexedItem[];
};

const OTHER_GROUP_KEY = '__other__';
const OTHER_GROUP_NAME = '其他文件';
const BUILD_ARTIFACT_SEGMENTS = ['/node_modules/', '/target/', '/.next/', '/dist/'] as const;

function hashProjectTone(label: string): number {
  let hash = 0;
  for (let i = 0; i < label.length; i += 1) {
    hash = (hash * 31 + label.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

function isBuildArtifactPath(filePath: string, info?: ResolvedProjectInfo): boolean {
  if (info?.isBuildArtifact) {
    return true;
  }
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  return BUILD_ARTIFACT_SEGMENTS.some((segment) => normalized.includes(segment));
}

function formatDisplayDirectory(filePath: string, repoRoot: string | null): string {
  const { directory } = splitPath(filePath);
  if (!repoRoot) return directory;
  const normalizedRoot = repoRoot.replace(/\/+$/, '');
  if (directory === normalizedRoot) return '.';
  if (directory.startsWith(`${normalizedRoot}/`)) {
    return directory.slice(normalizedRoot.length + 1);
  }
  return directory;
}

export function ProjectGroupedView({
  items,
  projectMap,
  selectedIndices,
  onSelect,
  onOpen,
  onContextMenu,
  onScopeDirectory,
  onOpenInTerminal,
  onCopyPaths,
  onVisibleQuickOpenPathsChange,
}: ProjectGroupedViewProps): React.JSX.Element {
  const onVisibleQuickOpenPathsChangeRef = useRef(onVisibleQuickOpenPathsChange);
  onVisibleQuickOpenPathsChangeRef.current = onVisibleQuickOpenPathsChange;
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedArtifactGroups, setExpandedArtifactGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pendingSelectRef = useRef<{
    rowIndex: number;
    options: { isShift: boolean; isMeta: boolean; isCtrl: boolean };
  } | null>(null);

  const groups = useMemo<ProjectGroup[]>(() => {
    const groupMap = new Map<string, ProjectGroup>();

    items.forEach((item, rowIndex) => {
      const info = projectMap[item.path];
      const artifact = isBuildArtifactPath(item.path, info);

      let key: string;
      let projectName: string;
      let repoRoot: string | null = null;
      let gitBranch: string | null = null;
      let isGitRepo = false;
      let isWorktree = false;
      let isOther = false;

      if (info?.repoRoot) {
        key = `repo:${info.repoRoot}`;
        repoRoot = info.repoRoot;
        projectName = info.projectName?.trim() || splitPath(info.repoRoot).name || info.repoRoot;
        gitBranch = info.gitBranch ?? null;
        isGitRepo = info.isGitRepo;
        isWorktree = info.isWorktree;
      } else {
        const badge = info?.projectName?.trim() || detectProjectBadge(item.path);
        if (badge) {
          key = `badge:${badge}`;
          projectName = badge;
          gitBranch = info?.gitBranch ?? null;
          isGitRepo = Boolean(info?.isGitRepo);
          isWorktree = Boolean(info?.isWorktree);
        } else {
          key = OTHER_GROUP_KEY;
          projectName = OTHER_GROUP_NAME;
          isOther = true;
        }
      }

      let group = groupMap.get(key);
      if (!group) {
        group = {
          key,
          projectName,
          repoRoot,
          gitBranch,
          isGitRepo,
          isWorktree,
          isOther,
          sourceEntries: [],
          artifactEntries: [],
        };
        groupMap.set(key, group);
      } else {
        if (!group.repoRoot && repoRoot) group.repoRoot = repoRoot;
        if (!group.gitBranch && gitBranch) group.gitBranch = gitBranch;
        if (!group.isGitRepo && isGitRepo) group.isGitRepo = true;
        if (!group.isWorktree && isWorktree) group.isWorktree = true;
      }

      const indexed: IndexedItem = { item, rowIndex };
      if (artifact) {
        group.artifactEntries.push(indexed);
      } else {
        group.sourceEntries.push(indexed);
      }
    });

    return Array.from(groupMap.values()).sort((a, b) => {
      if (a.isOther !== b.isOther) return a.isOther ? 1 : -1;
      if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
      if (a.sourceEntries.length !== b.sourceEntries.length) {
        return b.sourceEntries.length - a.sourceEntries.length;
      }
      const totalA = a.sourceEntries.length + a.artifactEntries.length;
      const totalB = b.sourceEntries.length + b.artifactEntries.length;
      if (totalA !== totalB) return totalB - totalA;
      return a.projectName.localeCompare(b.projectName);
    });
  }, [items, projectMap]);

  const { quickOpenIndexByRow, quickOpenPaths } = useMemo(() => {
    const map = new Map<number, number>();
    const paths: string[] = [];
    let next = 1;
    for (const group of groups) {
      if (collapsedGroups.has(group.key)) continue;
      for (const entry of group.sourceEntries) {
        if (next > 9) break;
        map.set(entry.rowIndex, next);
        paths.push(entry.item.path);
        next += 1;
      }
      if (next > 9) break;
    }
    return { quickOpenIndexByRow: map, quickOpenPaths: paths };
  }, [collapsedGroups, groups]);

  useEffect(() => {
    onVisibleQuickOpenPathsChangeRef.current?.(quickOpenPaths);
  }, [quickOpenPaths]);

  useEffect(() => {
    return () => {
      onVisibleQuickOpenPathsChangeRef.current?.([]);
    };
  }, []);

  const toggleGroupCollapsed = (groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  };

  const toggleArtifactsExpanded = (groupKey: string) => {
    setExpandedArtifactGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  };

  const renderFileRow = (
    entry: IndexedItem,
    repoRoot: string | null,
    isArtifact: boolean,
  ): React.JSX.Element => {
    const { item, rowIndex } = entry;
    const path = item.path;
    const { name } = splitPath(path);
    const displayDir = formatDisplayDirectory(path, repoRoot);
    const isSelected = selectedIndices.has(rowIndex);
    const metadata = item.metadata;
    const isDir = metadata?.type === 1;
    const sizeBytes = metadata?.size ?? item.size;
    const mtimeSec = metadata?.mtime ?? item.mtime;
    const sizeText = isDir ? '—' : formatBytes(sizeBytes);
    const mtimeText = formatTimestamp(mtimeSec);
    const quickOpenIndex = isArtifact ? undefined : quickOpenIndexByRow.get(rowIndex);

    const handleMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      // Visual grouping reorders and hides collapsed/artifact entries relative to raw rowIndex,
      // so treat Shift+Click as additive toggle instead of a raw-index range bleed.
      const options = {
        isShift: false,
        isMeta: e.metaKey || e.shiftKey,
        isCtrl: e.ctrlKey,
      };
      if (!isSelected || hasModifierKey(e, { includeAlt: false })) {
        onSelect(rowIndex, options);
        pendingSelectRef.current = null;
        return;
      }
      pendingSelectRef.current = { rowIndex, options };
    };

    const handleMouseUp = (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const pending = pendingSelectRef.current;
      if (!pending || pending.rowIndex !== rowIndex) return;
      pendingSelectRef.current = null;
      onSelect(pending.rowIndex, pending.options);
    };

    const handleDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (path) {
        onOpen(path);
      }
    };

    const handleContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      onContextMenu?.(e, path, rowIndex);
    };

    const rowClassName = [
      'velo-project-row',
      isSelected ? 'is-selected' : '',
      isArtifact ? 'is-artifact' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div
        key={`${rowIndex}:${path}`}
        className={rowClassName}
        data-row-path={path}
        data-artifact={isArtifact ? 'true' : undefined}
        aria-selected={isSelected}
        title={path}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
      >
        <div className="velo-project-row__main">
          <span className="velo-project-row__name">{name || path}</span>
          {quickOpenIndex != null ? (
            <kbd className="velo-row-kbd">⌘{quickOpenIndex}</kbd>
          ) : null}
          <span className="velo-project-row__dir" title={displayDir}>
            {displayDir}
          </span>
        </div>
        <div className="velo-project-row__meta">
          <span className={`velo-project-row__size velo-tabular${isDir ? ' muted' : ''}`}>
            {sizeText}
          </span>
          <span className={`velo-project-row__mtime velo-tabular${!mtimeText ? ' muted' : ''}`}>
            {mtimeText ?? '—'}
          </span>
        </div>
      </div>
    );
  };

  if (items.length === 0) {
    return (
      <div className="velo-project-view velo-project-view--empty" role="status">
        没有匹配的文件
      </div>
    );
  }

  return (
    <div className="velo-project-view" role="region" aria-label="按 Git 项目聚合的结果">
      {groups.map((group) => {
        const isCollapsed = collapsedGroups.has(group.key);
        const totalCount = group.sourceEntries.length + group.artifactEntries.length;
        const onlyArtifacts = group.sourceEntries.length === 0 && group.artifactEntries.length > 0;
        const showArtifacts = onlyArtifacts || expandedArtifactGroups.has(group.key);
        const canScope = Boolean(group.repoRoot && onScopeDirectory);
        const canOpenTerminal = Boolean(group.repoRoot && onOpenInTerminal);
        const copyablePaths = group.sourceEntries.map((entry) => entry.item.path);
        const tone = group.isOther ? null : hashProjectTone(group.projectName);

        return (
          <section
            key={group.key}
            className={`velo-project-card${isCollapsed ? ' is-collapsed' : ''}${
              group.isOther ? ' is-other' : ''
            }${tone != null ? ` velo-project-card--t${tone}` : ''}`}
            data-project-key={group.key}
            data-repo-root={group.repoRoot ?? undefined}
          >
            <div className="velo-project-card__header">
              <button
                type="button"
                className="velo-project-card__toggle"
                aria-expanded={!isCollapsed}
                onClick={() => toggleGroupCollapsed(group.key)}
              >
                <svg
                  className="velo-project-card__chevron"
                  viewBox="0 0 12 12"
                  aria-hidden="true"
                >
                  <path d="M2.5 4.5L6 8l3.5-3.5" />
                </svg>
                {group.isGitRepo ? (
                  <svg
                    className="velo-project-card__icon"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                  >
                    <circle cx="4.5" cy="3.5" r="1.5" />
                    <circle cx="4.5" cy="12.5" r="1.5" />
                    <circle cx="11.5" cy="5.5" r="1.5" />
                    <path d="M4.5 5v6M11.5 7v1.5a2 2 0 0 1-2 2H6" />
                  </svg>
                ) : (
                  <svg
                    className="velo-project-card__icon"
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                  >
                    <path d="M2.5 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.3 1.5h4A1.5 1.5 0 0 1 13.5 6.5v5a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V5z" />
                  </svg>
                )}
                <span className="velo-project-card__name">{group.projectName}</span>
                {group.gitBranch ? (
                  <span className="velo-project-card__branch" title={`分支：${group.gitBranch}`}>
                    {group.gitBranch}
                  </span>
                ) : null}
                {group.isWorktree ? (
                  <span className="velo-project-card__worktree">Worktree</span>
                ) : null}
                <span
                  className="velo-project-card__count velo-tabular"
                  title={
                    group.artifactEntries.length > 0
                      ? `源码 ${group.sourceEntries.length} 个，构建/依赖产物 ${group.artifactEntries.length} 个`
                      : `共 ${totalCount} 个匹配项`
                  }
                >
                  {totalCount}
                </span>
              </button>

              {canScope || canOpenTerminal || onCopyPaths ? (
                <div className="velo-project-card__actions">
                  {canScope && group.repoRoot ? (
                    <button
                      type="button"
                      className="velo-project-action-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onScopeDirectory?.(group.repoRoot!);
                      }}
                    >
                      限定此项目
                    </button>
                  ) : null}
                  {canOpenTerminal && group.repoRoot ? (
                    <button
                      type="button"
                      className="velo-project-action-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInTerminal?.(group.repoRoot!);
                      }}
                    >
                      终端
                    </button>
                  ) : null}
                  {onCopyPaths ? (
                    <button
                      type="button"
                      className="velo-project-action-btn"
                      disabled={copyablePaths.length === 0}
                      title={
                        copyablePaths.length === 0
                          ? '该组暂无源码文件路径'
                          : `复制 ${copyablePaths.length} 个源码文件路径`
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        if (copyablePaths.length === 0) return;
                        onCopyPaths(copyablePaths);
                      }}
                    >
                      复制路径
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            {!isCollapsed ? (
              <div className="velo-project-card__body">
                {group.sourceEntries.map((entry) =>
                  renderFileRow(entry, group.repoRoot, false),
                )}

                {onlyArtifacts ? (
                  <div className="velo-project-artifacts-note">当前命中均为构建/依赖产物</div>
                ) : null}

                {showArtifacts
                  ? group.artifactEntries.map((entry) =>
                      renderFileRow(entry, group.repoRoot, true),
                    )
                  : null}

                {!onlyArtifacts && group.artifactEntries.length > 0 ? (
                  <button
                    type="button"
                    className="velo-project-artifacts-toggle"
                    aria-expanded={showArtifacts}
                    onClick={() => toggleArtifactsExpanded(group.key)}
                  >
                    {showArtifacts
                      ? `收起 ${group.artifactEntries.length} 个构建/依赖产物`
                      : `显示 ${group.artifactEntries.length} 个构建/依赖产物（node_modules / target 等）`}
                  </button>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
