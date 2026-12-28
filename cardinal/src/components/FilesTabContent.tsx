import React, { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ColumnHeader } from './ColumnHeader';
import { StateDisplay, type DisplayState } from './StateDisplay';
import { VirtualList } from './VirtualList';
import { ThumbnailGrid } from './ThumbnailGrid';
import { ProjectGroupedView } from './ProjectGroupedView';
import type { ColumnKey } from '../constants';
import type { VirtualListHandle } from './VirtualList';
import type { NodeInfoResponse, SearchResultItem } from '../types/search';
import type { SlabIndex } from '../types/slab';
import type { SortKey, SortState } from '../types/sort';
import type { ResolvedProjectInfo, ViewMode } from '../types/velo';

const GRID_INITIAL_LIMIT = 240;
const GRID_LOAD_STEP = 240;
const PROJECT_INITIAL_LIMIT = 240;
const PROJECT_LOAD_STEP = 240;
const PROJECT_RESOLVE_CHUNK_SIZE = 400;

type FilesTabContentProps = {
  headerRef: React.Ref<HTMLDivElement>;
  onResizeStart: (columnKey: ColumnKey) => (event: ReactMouseEvent<HTMLSpanElement>) => void;
  onHeaderContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
  displayState: DisplayState;
  searchErrorMessage: string | null;
  currentQuery: string;
  currentDirectoryQuery: string;
  virtualListRef: React.Ref<VirtualListHandle>;
  results: SlabIndex[];
  // Bumps when backend search results change; useDataLoader treats it as a data-cache reset.
  dataResultsVersion: number;
  // Bumps when visible ordering changes; VirtualList uses it for viewport-dependent refresh work.
  displayedResultsVersion: number;
  rowHeight: number;
  overscan: number;
  renderRow: (
    rowIndex: number,
    item: SearchResultItem | undefined,
    rowStyle: CSSProperties,
  ) => ReactNode;
  onScrollSync: (scrollLeft: number) => void;
  sortState: SortState;
  onSortToggle: (sortKey: SortKey) => void;
  sortDisabled: boolean;
  sortDisabledTooltip: string | null;
  viewMode?: ViewMode;
  selectedIndices?: ReadonlySet<number>;
  activeIndex?: number | null;
  selectedPathsForDrag?: readonly string[];
  onGridSelect?: (
    rowIndex: number,
    options: { isShift: boolean; isMeta: boolean; isCtrl: boolean },
  ) => void;
  onGridOpen?: (path: string) => void;
  onGridContextMenu?: (
    event: ReactMouseEvent<HTMLDivElement>,
    path: string,
    rowIndex: number,
  ) => void;
  onGridItemsResolved?: (items: readonly SearchResultItem[]) => void;
  deferGridFetch?: boolean;
  onScopeDirectory?: (path: string) => void;
  onOpenInTerminal?: (path: string) => void;
  onCopyPaths?: (paths: readonly string[]) => void;
  onProjectQuickOpenPathsChange?: (paths: readonly string[]) => void;
  hideColumnHeader?: boolean;
};

const toSearchResultItem = (node: NodeInfoResponse): SearchResultItem => ({
  path: node.path,
  metadata: node.metadata ?? undefined,
  size: node.size ?? node.metadata?.size,
  mtime: node.mtime ?? node.metadata?.mtime,
  ctime: node.ctime ?? node.metadata?.ctime,
  icon: node.icon ?? undefined,
});

export function FilesTabContent({
  headerRef,
  onResizeStart,
  onHeaderContextMenu,
  displayState,
  searchErrorMessage,
  currentQuery,
  currentDirectoryQuery,
  virtualListRef,
  results,
  dataResultsVersion,
  displayedResultsVersion,
  rowHeight,
  overscan,
  renderRow,
  onScrollSync,
  sortState,
  onSortToggle,
  sortDisabled,
  sortDisabledTooltip,
  viewMode = 'list',
  selectedIndices,
  activeIndex = null,
  selectedPathsForDrag,
  onGridSelect,
  onGridOpen,
  onGridContextMenu,
  onGridItemsResolved,
  deferGridFetch = false,
  onScopeDirectory,
  onOpenInTerminal,
  onCopyPaths,
  onProjectQuickOpenPathsChange,
  hideColumnHeader = false,
}: FilesTabContentProps): React.JSX.Element {
  const isGridMode = viewMode === 'grid';
  const isProjectsMode = viewMode === 'projects';
  const showColumnHeader = !hideColumnHeader && !isGridMode && !isProjectsMode;

  const [gridLimit, setGridLimit] = useState(GRID_INITIAL_LIMIT);
  const [gridItems, setGridItems] = useState<SearchResultItem[]>([]);
  const [gridLoading, setGridLoading] = useState(false);

  const [projectLimit, setProjectLimit] = useState(PROJECT_INITIAL_LIMIT);
  const [projectItems, setProjectItems] = useState<SearchResultItem[]>([]);
  const [projectMap, setProjectMap] = useState<Record<string, ResolvedProjectInfo>>({});
  const [projectLoading, setProjectLoading] = useState(false);

  const materializedReqSeqRef = useRef(0);
  const resolvedProjectPathsRef = useRef<Set<string>>(new Set());
  const onGridItemsResolvedRef = useRef(onGridItemsResolved);
  onGridItemsResolvedRef.current = onGridItemsResolved;
  const onProjectQuickOpenPathsChangeRef = useRef(onProjectQuickOpenPathsChange);
  onProjectQuickOpenPathsChangeRef.current = onProjectQuickOpenPathsChange;

  useEffect(() => {
    setGridLimit(GRID_INITIAL_LIMIT);
    setGridItems([]);
    setProjectLimit(PROJECT_INITIAL_LIMIT);
    setProjectItems([]);
    setProjectMap({});
    resolvedProjectPathsRef.current = new Set();
    onGridItemsResolvedRef.current?.([]);
    onProjectQuickOpenPathsChangeRef.current?.([]);
  }, [displayedResultsVersion]);

  useEffect(() => {
    if ((!isGridMode && !isProjectsMode) || displayState !== 'results' || results.length === 0) {
      materializedReqSeqRef.current += 1;
      setGridItems([]);
      setGridLoading(false);
      setProjectItems([]);
      setProjectMap({});
      resolvedProjectPathsRef.current = new Set();
      setProjectLoading(false);
      onGridItemsResolvedRef.current?.([]);
      onProjectQuickOpenPathsChangeRef.current?.([]);
      return;
    }

    if (deferGridFetch) {
      return;
    }

    const activeLimit = isGridMode ? gridLimit : projectLimit;
    const slice = results.slice(0, activeLimit);
    const seq = materializedReqSeqRef.current + 1;
    materializedReqSeqRef.current = seq;

    if (isGridMode) {
      setGridLoading(true);
      setProjectLoading(false);
      onProjectQuickOpenPathsChangeRef.current?.([]);
    } else {
      setProjectLoading(true);
      setGridLoading(false);
    }

    void invoke<NodeInfoResponse[]>('get_nodes_info', {
      results: slice,
      includeIcons: false,
    })
      .then((nodes) => {
        if (materializedReqSeqRef.current !== seq) return;
        const resolved = nodes.map(toSearchResultItem);
        onGridItemsResolvedRef.current?.(resolved);

        if (isGridMode) {
          setGridItems(resolved);
          setGridLoading(false);
          return;
        }

        setProjectItems(resolved);
        setProjectLoading(false);

        const missingPaths = resolved
          .map((item) => item.path)
          .filter((p) => p && !resolvedProjectPathsRef.current.has(p));
        if (missingPaths.length === 0) {
          return;
        }

        const chunks: string[][] = [];
        for (let i = 0; i < missingPaths.length; i += PROJECT_RESOLVE_CHUNK_SIZE) {
          chunks.push(missingPaths.slice(i, i + PROJECT_RESOLVE_CHUNK_SIZE));
        }

        void (async () => {
          for (const chunk of chunks) {
            if (materializedReqSeqRef.current !== seq) return;
            const infos = await invoke<ResolvedProjectInfo[]>('resolve_git_projects', {
              paths: chunk,
            }).catch(() => [] as ResolvedProjectInfo[]);
            if (materializedReqSeqRef.current !== seq) return;
            if (!Array.isArray(infos) || infos.length === 0) continue;
            setProjectMap((prev) => {
              const next = { ...prev };
              for (const info of infos) {
                if (info && info.path) {
                  next[info.path] = info;
                  resolvedProjectPathsRef.current.add(info.path);
                }
              }
              return next;
            });
          }
        })();
      })
      .catch(() => {
        if (materializedReqSeqRef.current !== seq) return;
        if (isGridMode) {
          setGridItems([]);
          setGridLoading(false);
        } else {
          setProjectItems([]);
          setProjectMap({});
          resolvedProjectPathsRef.current = new Set();
          setProjectLoading(false);
          onProjectQuickOpenPathsChangeRef.current?.([]);
        }
        onGridItemsResolvedRef.current?.([]);
      });

    return () => {
      materializedReqSeqRef.current += 1;
    };
  }, [
    deferGridFetch,
    displayState,
    gridLimit,
    isGridMode,
    isProjectsMode,
    projectLimit,
    results,
    displayedResultsVersion,
  ]);

  const hasMoreGridItems = isGridMode && results.length > gridItems.length && !gridLoading;
  const hasMoreProjectItems =
    isProjectsMode && results.length > projectItems.length && !projectLoading;

  return (
    <div className="scroll-area">
      {showColumnHeader ? (
        <ColumnHeader
          ref={headerRef}
          onResizeStart={onResizeStart}
          onContextMenu={onHeaderContextMenu}
          sortState={sortState}
          onSortToggle={onSortToggle}
          sortDisabled={sortDisabled}
          sortDisabledTooltip={sortDisabledTooltip}
        />
      ) : null}
      <div className="flex-fill">
        {displayState !== 'results' ? (
          <StateDisplay
            state={displayState}
            message={searchErrorMessage}
            query={currentQuery}
            directoryQuery={currentDirectoryQuery}
          />
        ) : isGridMode ? (
          <div className="velo-grid-host">
            {(gridLoading || deferGridFetch) && gridItems.length === 0 ? (
              <StateDisplay
                state="loading"
                message={null}
                query={currentQuery}
                directoryQuery={currentDirectoryQuery}
              />
            ) : (
              <>
                <ThumbnailGrid
                  items={gridItems}
                  dataVersion={displayedResultsVersion}
                  selectedIndices={selectedIndices ?? new Set<number>()}
                  activeIndex={activeIndex}
                  selectedPathsForDrag={selectedPathsForDrag}
                  onSelect={onGridSelect ?? (() => {})}
                  onOpen={onGridOpen ?? (() => {})}
                  onContextMenu={onGridContextMenu}
                />
                {hasMoreGridItems ? (
                  <div className="velo-grid-load-more-bar">
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-tabular"
                      onClick={() => setGridLimit((prev) => prev + GRID_LOAD_STEP)}
                    >
                      加载更多结果（已显示 {gridItems.length.toLocaleString()} /{' '}
                      {results.length.toLocaleString()}）
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : isProjectsMode ? (
          <div className="velo-project-host">
            {(projectLoading || deferGridFetch) && projectItems.length === 0 ? (
              <StateDisplay
                state="loading"
                message={null}
                query={currentQuery}
                directoryQuery={currentDirectoryQuery}
              />
            ) : (
              <>
                <ProjectGroupedView
                  items={projectItems}
                  projectMap={projectMap}
                  selectedIndices={selectedIndices ?? new Set<number>()}
                  onSelect={onGridSelect ?? (() => {})}
                  onOpen={onGridOpen ?? (() => {})}
                  onContextMenu={onGridContextMenu}
                  onScopeDirectory={onScopeDirectory}
                  onOpenInTerminal={onOpenInTerminal}
                  onCopyPaths={onCopyPaths}
                  onVisibleQuickOpenPathsChange={onProjectQuickOpenPathsChange}
                />
                {hasMoreProjectItems ? (
                  <div className="velo-grid-load-more-bar">
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-tabular"
                      onClick={() => setProjectLimit((prev) => prev + PROJECT_LOAD_STEP)}
                    >
                      加载更多结果（已显示 {projectItems.length.toLocaleString()} /{' '}
                      {results.length.toLocaleString()}）
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <VirtualList
            ref={virtualListRef}
            results={results}
            dataResultsVersion={dataResultsVersion}
            displayedResultsVersion={displayedResultsVersion}
            rowHeight={rowHeight}
            overscan={overscan}
            renderRow={renderRow}
            onScrollSync={onScrollSync}
          />
        )}
      </div>
    </div>
  );
}
