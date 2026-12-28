import React, { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ColumnHeader } from './ColumnHeader';
import { StateDisplay, type DisplayState } from './StateDisplay';
import { VirtualList } from './VirtualList';
import { ThumbnailGrid } from './ThumbnailGrid';
import type { ColumnKey } from '../constants';
import type { VirtualListHandle } from './VirtualList';
import type { NodeInfoResponse, SearchResultItem } from '../types/search';
import type { SlabIndex } from '../types/slab';
import type { SortKey, SortState } from '../types/sort';
import type { ViewMode } from '../types/velo';

const GRID_INITIAL_LIMIT = 240;
const GRID_LOAD_STEP = 240;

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
}: FilesTabContentProps): React.JSX.Element {
  const isGridMode = viewMode === 'grid';
  const [gridLimit, setGridLimit] = useState(GRID_INITIAL_LIMIT);
  const [gridItems, setGridItems] = useState<SearchResultItem[]>([]);
  const [gridLoading, setGridLoading] = useState(false);
  const gridReqSeqRef = useRef(0);
  const onGridItemsResolvedRef = useRef(onGridItemsResolved);
  onGridItemsResolvedRef.current = onGridItemsResolved;

  useEffect(() => {
    setGridLimit(GRID_INITIAL_LIMIT);
    setGridItems([]);
    onGridItemsResolvedRef.current?.([]);
  }, [displayedResultsVersion]);

  useEffect(() => {
    if (!isGridMode || displayState !== 'results' || results.length === 0) {
      gridReqSeqRef.current += 1;
      setGridItems([]);
      setGridLoading(false);
      onGridItemsResolvedRef.current?.([]);
      return;
    }

    if (deferGridFetch) {
      return;
    }

    const slice = results.slice(0, gridLimit);
    const seq = gridReqSeqRef.current + 1;
    gridReqSeqRef.current = seq;
    setGridLoading(true);

    void invoke<NodeInfoResponse[]>('get_nodes_info', {
      results: slice,
      includeIcons: false,
    })
      .then((nodes) => {
        if (gridReqSeqRef.current !== seq) return;
        const resolved = nodes.map(toSearchResultItem);
        setGridItems(resolved);
        onGridItemsResolvedRef.current?.(resolved);
        setGridLoading(false);
      })
      .catch(() => {
        if (gridReqSeqRef.current !== seq) return;
        setGridItems([]);
        onGridItemsResolvedRef.current?.([]);
        setGridLoading(false);
      });

    return () => {
      gridReqSeqRef.current += 1;
    };
  }, [deferGridFetch, displayState, gridLimit, isGridMode, results, displayedResultsVersion]);

  const hasMoreGridItems = isGridMode && results.length > gridItems.length && !gridLoading;

  return (
    <div className="scroll-area">
      {!isGridMode ? (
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
            {gridLoading && gridItems.length === 0 ? (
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
