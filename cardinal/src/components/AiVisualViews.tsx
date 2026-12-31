import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AI_MODALITY_LABELS, type AiSearchHit } from '../types/ai';
import {
  AI_MODALITY_COLORS,
  type AiClustersResponse,
  type AiSimilarCluster,
  type AiVisualMapPoint,
  type AiVisualMapResponse,
} from '../types/aiVisual';
import { useAiSingleThumbnail, useAiThumbnails } from '../hooks/useAiThumbnails';

/* ==========================================================================
   1. Similar Clusters View (相似款聚类)
   ========================================================================== */

export type AiClustersViewProps = {
  data: AiClustersResponse | null;
  isLoading: boolean;
  threshold: number;
  onThresholdChange: (threshold: number) => void;
  selectedPath?: string | null;
  onSelectHit: (hit: AiSearchHit) => void;
  onOpenHit?: (hit: AiSearchHit) => Promise<void> | void;
  onFindSimilar?: (hit: AiSearchHit) => Promise<void> | void;
  onCompareCluster?: (members: AiSearchHit[]) => void;
  onSelectColor?: (hex: string) => void;
  error?: string | null;
  onRefresh?: () => void;
  className?: string;
};

type ClusterCardProps = {
  cluster: AiSimilarCluster;
  thumbnails: Record<string, string>;
  selectedPath?: string | null;
  onSelectHit: (hit: AiSearchHit) => void;
  onOpenHit?: (hit: AiSearchHit) => Promise<void> | void;
  onFindSimilar?: (hit: AiSearchHit) => Promise<void> | void;
  onCompareCluster?: (members: AiSearchHit[]) => void;
  onSelectColor?: (hex: string) => void;
};

function ClusterCard({
  cluster,
  thumbnails,
  selectedPath,
  onSelectHit,
  onOpenHit,
  onFindSimilar,
  onCompareCluster,
  onSelectColor,
}: ClusterCardProps): React.JSX.Element {
  const simPct = Math.round(Math.min(1, Math.max(0, cluster.avg_similarity)) * 100);
  const totalRatio = cluster.dominant_colors.reduce(
    (sum, c) => sum + (Number.isFinite(c.ratio) && c.ratio > 0 ? c.ratio : 0),
    0,
  );
  const seed = cluster.members[0] ?? null;
  const canCompare = Boolean(cluster.members.length >= 2 && onCompareCluster);

  return (
    <article className="velo-ai-cluster-card">
      <header className="velo-ai-cluster-card__header">
        <div className="velo-ai-cluster-card__title-group">
          <h4 className="velo-ai-cluster-card__title" title={cluster.title}>
            {cluster.title}
          </h4>
          <span className="velo-ai-badge velo-ai-badge--accent">相似度 {simPct}%</span>
          <span className="velo-ai-badge velo-ai-badge--muted">{cluster.members.length} 项</span>
        </div>
        {(canCompare || (seed && onFindSimilar)) && (
          <div className="velo-ai-cluster-card__actions">
            {canCompare && (
              <button
                type="button"
                className="velo-ai-pill"
                onClick={() => onCompareCluster?.(cluster.members)}
              >
                并排对比
              </button>
            )}
            {seed && onFindSimilar && (
              <button
                type="button"
                className="velo-ai-pill"
                onClick={() => void onFindSimilar(seed)}
              >
                以此展开相似搜索
              </button>
            )}
          </div>
        )}
      </header>

      {cluster.dominant_colors.length > 0 && (
        <div className="velo-ai-cluster-card__ribbon" role="group" aria-label="本组共享主色">
          {cluster.dominant_colors.slice(0, 6).map((color, idx) => {
            const grow =
              totalRatio > 0 && Number.isFinite(color.ratio) && color.ratio > 0 ? color.ratio : 1;
            return (
              <button
                key={`${color.hex}-${idx}`}
                type="button"
                className="velo-ai-cluster-card__ribbon-seg"
                style={{ flexGrow: grow, backgroundColor: color.hex }}
                title={`按主色 ${color.hex.toUpperCase()} 筛选`}
                aria-label={`按主色 ${color.hex.toUpperCase()} 筛选`}
                onClick={() => onSelectColor?.(color.hex)}
              />
            );
          })}
        </div>
      )}

      <div className="velo-ai-cluster-strip">
        {cluster.members.map((member) => {
          const thumb = thumbnails[member.path];
          const isSelected = selectedPath === member.path;
          const rawSim =
            member.cosine != null && Number.isFinite(member.cosine)
              ? member.cosine
              : Number.isFinite(member.score)
                ? member.score
                : null;
          const memberSimPct =
            rawSim != null && rawSim > 0
              ? Math.round(Math.min(1, Math.max(0, rawSim)) * 100)
              : null;
          return (
            <button
              key={member.path}
              type="button"
              className={`velo-ai-cluster-tile${isSelected ? ' is-selected' : ''}`}
              onClick={() => onSelectHit(member)}
              onDoubleClick={() => void onOpenHit?.(member)}
              title={member.filename}
              aria-label={`查看 ${member.filename}`}
              aria-pressed={isSelected}
            >
              <span className="velo-ai-cluster-tile__media">
                {thumb ? (
                  <img
                    src={thumb}
                    alt={member.filename}
                    className="velo-ai-cluster-tile__img"
                    draggable={false}
                  />
                ) : (
                  <span className="velo-ai-cluster-tile__fallback">
                    {AI_MODALITY_LABELS[member.modality]}
                  </span>
                )}
                {member.starred && (
                  <span className="velo-ai-cluster-tile__star" aria-label="已收藏">
                    ★
                  </span>
                )}
                {memberSimPct != null && (
                  <span className="velo-ai-cluster-tile__sim">{memberSimPct}%</span>
                )}
              </span>
              <span className="velo-ai-cluster-tile__name">{member.filename}</span>
            </button>
          );
        })}
      </div>
    </article>
  );
}

export function AiClustersView({
  data,
  isLoading,
  threshold,
  onThresholdChange,
  selectedPath = null,
  onSelectHit,
  onOpenHit,
  onFindSimilar,
  onCompareCluster,
  onSelectColor,
  error = null,
  onRefresh,
  className,
}: AiClustersViewProps): React.JSX.Element {
  const memberPaths = useMemo(() => {
    if (!data) return [];
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const cluster of data.clusters) {
      for (const member of cluster.members) {
        if (!seen.has(member.path)) {
          seen.add(member.path);
          paths.push(member.path);
        }
      }
    }
    return paths;
  }, [data]);

  const thumbnails = useAiThumbnails(memberPaths, 240);
  const rootClassName = ['velo-ai-clusters-view', className].filter(Boolean).join(' ');

  const thresholdHint =
    threshold >= 0.89 ? '高度近似 / 同款多角度' : threshold <= 0.78 ? '同系列风格' : '视觉相似';

  return (
    <div className={rootClassName}>
      <div className="velo-ai-clusters-toolbar">
        <div className="velo-ai-clusters-toolbar__summary">
          {data ? (
            <>
              <span>
                发现 <strong>{data.clusters.length}</strong> 组相似系列 · 共{' '}
                <strong>{data.total_clustered_files}</strong> 个文件
              </span>
              <span className="velo-ai-clusters-toolbar__meta">
                已评估 {data.total_evaluated_files} 项 · {Math.round(data.elapsed_ms)}ms
              </span>
            </>
          ) : (
            <span>{isLoading ? '正在计算视觉相似聚类…' : '暂无聚类结果'}</span>
          )}
        </div>

        <div className="velo-ai-clusters-toolbar__controls">
          <label className="velo-ai-clusters-slider">
            <span className="velo-ai-clusters-slider__label">
              相似度阈值 <strong>{Math.round(threshold * 100)}%</strong>（{thresholdHint}）
            </span>
            <input
              type="range"
              min={0.72}
              max={0.94}
              step={0.01}
              value={threshold}
              onChange={(e) => onThresholdChange(parseFloat(e.target.value))}
              aria-label="相似聚类阈值"
            />
          </label>
          {onRefresh && (
            <button type="button" className="velo-ai-pill" onClick={onRefresh} disabled={isLoading}>
              {isLoading ? '计算中…' : '刷新'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="velo-ai-alert" role="alert">
          <span className="velo-ai-alert__text">{error}</span>
        </div>
      )}

      {isLoading && !data ? (
        <div className="velo-ai-empty">
          <p className="velo-ai-empty__title">正在按视觉向量自动聚类…</p>
          <p className="velo-ai-empty__desc">将在本地找出同系列、相似构图与近似重复的文件。</p>
        </div>
      ) : !data || data.clusters.length === 0 ? (
        <div className="velo-ai-empty">
          <p className="velo-ai-empty__title">当前阈值下未发现相似系列</p>
          <p className="velo-ai-empty__desc">
            可尝试向左调低相似度阈值（例如 76%），以发现更多同风格或同系列素材。
          </p>
        </div>
      ) : (
        <div className="velo-ai-clusters-list">
          {data.clusters.map((cluster) => (
            <ClusterCard
              key={cluster.id}
              cluster={cluster}
              thumbnails={thumbnails}
              selectedPath={selectedPath}
              onSelectHit={onSelectHit}
              onOpenHit={onOpenHit}
              onFindSimilar={onFindSimilar}
              onCompareCluster={onCompareCluster}
              onSelectColor={onSelectColor}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
   2. 2D Semantic Constellation Map View (语义星图 2D)
   ========================================================================== */

export type AiVisualMapViewProps = {
  data: AiVisualMapResponse | null;
  isLoading: boolean;
  focusPath?: string | null;
  onFocusChange: (path: string | null) => void;
  onSelectHit: (hit: AiSearchHit) => void;
  onOpenHit?: (hit: AiSearchHit) => Promise<void> | void;
  error?: string | null;
  onRefresh?: () => void;
  className?: string;
};

type MapColorMode = 'color' | 'modality';

const VIEW_WIDTH = 920;
const VIEW_HEIGHT = 560;
const MAP_PADDING = 56;
const MIN_ZOOM = 0.6;
const MAX_ZOOM = 6;

function getFolderDisplayName(folder: string): string | null {
  const trimmed = folder.trim().replace(/[\\/]+$/, '');
  if (!trimmed || trimmed === '.') return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1]?.trim() ?? '';
  if (!base || base === '.') return null;
  return base;
}

type MapLandmark = {
  label: string;
  cx: number;
  cy: number;
  count: number;
};

type MapNeighborItem = {
  point: AiVisualMapPoint;
  similarity: number | null;
  isFocus: boolean;
};

function pointToSearchHit(
  point: AiVisualMapPoint,
  edgeSimilarity: number | null,
): AiSearchHit {
  const sim = edgeSimilarity ?? point.similarity_to_focus;
  return {
    path: point.path,
    filename: point.filename,
    modality: point.modality,
    score: sim != null && Number.isFinite(sim) ? sim : 1,
    z_score: null,
    cosine: sim != null && Number.isFinite(sim) ? sim : null,
    match_sources: sim != null ? ['visual_similar'] : ['semantic'],
    excerpt: point.excerpt,
    loc: null,
    loc_end: null,
    dominant_colors: point.dominant_colors,
    modified_ts: point.modified_ts,
    size_bytes: point.size_bytes,
    width: point.width,
    height: point.height,
    tags: point.tags ?? [],
    note: point.note ?? null,
    starred: Boolean(point.starred),
  };
}

type MapHoverCardProps = {
  point: AiVisualMapPoint;
  similarity: number | null;
  screenX: number;
  screenY: number;
  containerWidth: number;
  containerHeight: number;
};

function MapHoverCard({
  point,
  similarity,
  screenX,
  screenY,
  containerWidth,
  containerHeight,
}: MapHoverCardProps): React.JSX.Element {
  const thumbUrl = useAiSingleThumbnail(point.path, 240);
  const cardWidth = 216;
  const cardHeight = 186;
  const flipLeft = screenX + 16 + cardWidth > containerWidth - 8;
  const flipTop = screenY + 16 + cardHeight > containerHeight - 8;
  const left = Math.max(8, flipLeft ? screenX - cardWidth - 14 : screenX + 14);
  const top = Math.max(8, flipTop ? screenY - cardHeight - 10 : screenY + 14);

  return (
    <div
      className="velo-ai-map-tooltip"
      style={{ left: `${left}px`, top: `${top}px`, width: `${cardWidth}px` }}
      role="tooltip"
    >
      <div className="velo-ai-map-tooltip__media">
        {thumbUrl ? (
          <img src={thumbUrl} alt={point.filename} draggable={false} />
        ) : (
          <span>{AI_MODALITY_LABELS[point.modality]}</span>
        )}
      </div>
      <div className="velo-ai-map-tooltip__body">
        <div className="velo-ai-map-tooltip__name" title={point.filename}>
          {point.filename}
        </div>
        <div className="velo-ai-map-tooltip__meta">
          <div className="velo-ai-map-tooltip__dots">
            {point.dominant_colors.slice(0, 4).map((color, idx) => (
              <span
                key={`${color.hex}-${idx}`}
                className="velo-ai-dot"
                style={{ backgroundColor: color.hex }}
              />
            ))}
          </div>
          {similarity != null && Number.isFinite(similarity) ? (
            <span className="velo-ai-badge velo-ai-badge--accent">
              相似度 {Math.round(Math.min(1, Math.max(0, similarity)) * 100)}%
            </span>
          ) : (
            <span className="velo-ai-source-badge">{AI_MODALITY_LABELS[point.modality]}</span>
          )}
        </div>
      </div>
    </div>
  );
}

export function AiVisualMapView({
  data,
  isLoading,
  focusPath = null,
  onFocusChange,
  onSelectHit,
  onOpenHit,
  error = null,
  onRefresh,
  className,
}: AiVisualMapViewProps): React.JSX.Element {
  const [colorMode, setColorMode] = useState<MapColorMode>('color');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [hovered, setHovered] = useState<{
    point: AiVisualMapPoint;
    clientX: number;
    clientY: number;
  } | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
    captured: boolean;
  } | null>(null);

  const points = data?.points ?? [];
  const edges = data?.edges ?? [];

  // Normalize arbitrary projection coordinates cleanly into SVG space.
  const projectedPoints = useMemo(() => {
    if (points.length === 0) return [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const p of points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }

    const spanX = maxX - minX || 1;
    const spanY = maxY - minY || 1;
    const usableW = VIEW_WIDTH - MAP_PADDING * 2;
    const usableH = VIEW_HEIGHT - MAP_PADDING * 2;

    return points.map((point) => ({
      point,
      cx:
        maxX === minX
          ? VIEW_WIDTH / 2
          : MAP_PADDING + ((point.x - minX) / spanX) * usableW,
      cy:
        maxY === minY
          ? VIEW_HEIGHT / 2
          : MAP_PADDING + ((point.y - minY) / spanY) * usableH,
    }));
  }, [points]);

  const coordByPath = useMemo(() => {
    const map = new Map<string, { point: AiVisualMapPoint; cx: number; cy: number }>();
    for (const item of projectedPoints) {
      map.set(item.point.path, item);
    }
    return map;
  }, [projectedPoints]);

  const neighborSimilarityMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!focusPath) return map;
    for (const edge of edges) {
      if (edge.source_path === focusPath) {
        map.set(edge.target_path, edge.similarity);
      } else if (edge.target_path === focusPath) {
        map.set(edge.source_path, edge.similarity);
      }
    }
    return map;
  }, [edges, focusPath]);

  const activeEdges = useMemo(() => {
    return edges
      .map((edge) => {
        const src = coordByPath.get(edge.source_path);
        const dst = coordByPath.get(edge.target_path);
        if (!src || !dst) return null;
        return { edge, src, dst };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [edges, coordByPath]);

  const landmarks = useMemo<MapLandmark[]>(() => {
    if (projectedPoints.length < 3) return [];
    const internalFolders = new Set([
      '_shots',
      '_opt',
      'output',
      'assets',
      'page-designs',
      'mobile-page-designs',
      'generated',
      'scripts',
      'data',
      '用所选项目新建的文件夹',
    ]);
    const groups = new Map<string, { sumX: number; sumY: number; count: number; isInternal: boolean }>();
    for (const item of projectedPoints) {
      const label = getFolderDisplayName(item.point.folder);
      if (!label) continue;
      const isInternal = label.startsWith('_') || internalFolders.has(label.toLowerCase());
      const existing = groups.get(label);
      if (existing) {
        existing.sumX += item.cx;
        existing.sumY += item.cy;
        existing.count += 1;
      } else {
        groups.set(label, { sumX: item.cx, sumY: item.cy, count: 1, isInternal });
      }
    }
    const candidates = Array.from(groups.entries())
      .filter(([, g]) => g.count >= 3)
      .sort((a, b) => Number(a[1].isInternal) - Number(b[1].isInternal) || b[1].count - a[1].count)
      .map(([label, g]) => ({
        label,
        cx: g.sumX / g.count,
        cy: g.sumY / g.count,
        count: g.count,
      }));
    // Prevent overlapping SVG landmark labels within 72px of an already placed landmark.
    const placed: MapLandmark[] = [];
    for (const cand of candidates) {
      if (placed.length >= 5) break;
      const tooClose = placed.some((p) => Math.hypot(p.cx - cand.cx, p.cy - cand.cy) < 72);
      if (!tooClose) placed.push(cand);
    }
    return placed;
  }, [projectedPoints]);

  const neighborStripItems = useMemo<MapNeighborItem[]>(() => {
    if (!focusPath || activeEdges.length === 0) return [];
    const focusEntry = coordByPath.get(focusPath);
    if (!focusEntry) return [];
    const seen = new Set<string>([focusPath]);
    const neighbors: MapNeighborItem[] = [];
    for (const { edge } of activeEdges) {
      const otherPath =
        edge.source_path === focusPath
          ? edge.target_path
          : edge.target_path === focusPath
            ? edge.source_path
            : null;
      if (!otherPath || seen.has(otherPath)) continue;
      const other = coordByPath.get(otherPath);
      if (!other) continue;
      seen.add(otherPath);
      neighbors.push({
        point: other.point,
        similarity: edge.similarity,
        isFocus: false,
      });
    }
    neighbors.sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0));
    return [
      { point: focusEntry.point, similarity: null, isFocus: true },
      ...neighbors.slice(0, 6),
    ];
  }, [activeEdges, coordByPath, focusPath]);

  const neighborStripPaths = useMemo(
    () => neighborStripItems.map((item) => item.point.path),
    [neighborStripItems],
  );
  const neighborThumbnails = useAiThumbnails(neighborStripPaths, 160);

  const clampPan = useCallback((x: number, y: number, currentZoom: number) => {
    const maxX = Math.max(VIEW_WIDTH * 0.65, (VIEW_WIDTH * currentZoom) / 2);
    const maxY = Math.max(VIEW_HEIGHT * 0.65, (VIEW_HEIGHT * currentZoom) / 2);
    return {
      x: Math.min(maxX, Math.max(-maxX, x)),
      y: Math.min(maxY, Math.max(-maxY, y)),
    };
  }, []);

  const handleResetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // Attach non-passive wheel listener so preventDefault() works cleanly in WebKit/Chromium.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.velo-ai-map-neighbors')) {
        return;
      }
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      setZoom((prev) => {
        const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, prev * factor));
        setPan((p) => clampPan(p.x, p.y, next));
        return next;
      });
    };
    stage.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onNativeWheel);
  }, [clampPan]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      // Never capture or pan when pressing interactive controls or SVG map nodes,
      // otherwise pointer capture retargets pointerup/click away from the node in WKWebView.
      if (
        e.target instanceof Element &&
        e.target.closest('button, .velo-ai-map-node, .velo-ai-map-neighbors')
      ) {
        return;
      }
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: pan.x,
        originY: pan.y,
        moved: false,
        captured: false,
      };
    },
    [pan.x, pan.y],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.abs(dx) <= 3 && Math.abs(dy) <= 3) {
        return;
      }
      drag.moved = true;
      if (!drag.captured) {
        drag.captured = true;
        e.currentTarget.setPointerCapture?.(drag.pointerId);
      }
      setPan(clampPan(drag.originX + dx, drag.originY + dy, zoomRef.current));
    },
    [clampPan],
  );

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag?.captured && e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
  }, []);

  const handlePointClick = useCallback(
    (point: AiVisualMapPoint) => {
      onFocusChange(point.path);
      const sim = neighborSimilarityMap.get(point.path) ?? point.similarity_to_focus;
      onSelectHit(pointToSearchHit(point, sim));
    },
    [neighborSimilarityMap, onFocusChange, onSelectHit],
  );

  const handlePointDoubleClick = useCallback(
    (point: AiVisualMapPoint) => {
      if (!onOpenHit) return;
      const sim = neighborSimilarityMap.get(point.path) ?? point.similarity_to_focus;
      void onOpenHit(pointToSearchHit(point, sim));
    },
    [neighborSimilarityMap, onOpenHit],
  );

  const getDotColor = useCallback(
    (point: AiVisualMapPoint): string => {
      if (colorMode === 'modality') {
        return AI_MODALITY_COLORS[point.modality];
      }
      return point.primary_hex || AI_MODALITY_COLORS[point.modality];
    },
    [colorMode],
  );

  const stageRect = stageRef.current?.getBoundingClientRect();
  const hoverLocalX = hovered && stageRect ? hovered.clientX - stageRect.left : 0;
  const hoverLocalY = hovered && stageRect ? hovered.clientY - stageRect.top : 0;
  const hoveredSim = hovered
    ? neighborSimilarityMap.get(hovered.point.path) ?? hovered.point.similarity_to_focus
    : null;

  const rootClassName = ['velo-ai-map-view', className].filter(Boolean).join(' ');

  return (
    <div className={rootClassName}>
      <div className="velo-ai-map-toolbar">
        <div className="velo-ai-map-toolbar__left">
          <div className="velo-ai-mode-switch" role="group" aria-label="星图着色模式">
            <button
              type="button"
              className={`velo-ai-mode-switch__btn${colorMode === 'color' ? ' is-active' : ''}`}
              aria-pressed={colorMode === 'color'}
              onClick={() => setColorMode('color')}
            >
              按主色着色
            </button>
            <button
              type="button"
              className={`velo-ai-mode-switch__btn${colorMode === 'modality' ? ' is-active' : ''}`}
              aria-pressed={colorMode === 'modality'}
              onClick={() => setColorMode('modality')}
            >
              按文件类型着色
            </button>
          </div>
          {data && (
            <span className="velo-ai-map-toolbar__meta">
              {points.length}/{data.total_candidates} 节点 · {Math.round(data.elapsed_ms)}ms
            </span>
          )}
        </div>

        <div className="velo-ai-map-toolbar__right">
          <button
            type="button"
            className="velo-ai-pill velo-ai-overview__compact-btn"
            onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z / 1.25))}
            aria-label="缩小"
          >
            −
          </button>
          <span className="velo-ai-map-toolbar__zoom">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            className="velo-ai-pill velo-ai-overview__compact-btn"
            onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z * 1.25))}
            aria-label="放大"
          >
            +
          </button>
          <button
            type="button"
            className="velo-ai-pill velo-ai-overview__compact-btn"
            onClick={handleResetView}
          >
            重置视图
          </button>
          {focusPath && (
            <button
              type="button"
              className="velo-ai-pill velo-ai-overview__compact-btn"
              onClick={() => onFocusChange(null)}
            >
              清除焦点
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              className="velo-ai-pill velo-ai-overview__compact-btn"
              onClick={onRefresh}
              disabled={isLoading}
            >
              {isLoading ? '计算中…' : '刷新'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="velo-ai-alert" role="alert">
          <span className="velo-ai-alert__text">{error}</span>
        </div>
      )}

      <div
        ref={stageRef}
        className="velo-ai-map-stage"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onMouseLeave={() => setHovered(null)}
      >
        {isLoading && points.length === 0 ? (
          <div className="velo-ai-empty">
            <p className="velo-ai-empty__title">正在投影 2D 语义星图…</p>
            <p className="velo-ai-empty__desc">相似画面与内容将在空间中自动聚合为星群。</p>
          </div>
        ) : points.length === 0 ? (
          <div className="velo-ai-empty">
            <p className="velo-ai-empty__title">暂无可绘制的语义节点</p>
            <p className="velo-ai-empty__desc">请先索引包含图片或文档的目录，即可探索星图。</p>
          </div>
        ) : (
          <svg
            className="velo-ai-map-svg"
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            preserveAspectRatio="xMidYMid meet"
            role="img"
            aria-label="2D 语义星图"
          >
            <g
              transform={`translate(${VIEW_WIDTH / 2 + pan.x}, ${VIEW_HEIGHT / 2 + pan.y}) scale(${zoom}) translate(${-VIEW_WIDTH / 2}, ${-VIEW_HEIGHT / 2})`}
            >
              {/* Similarity Neighbor Edges */}
              <g className="velo-ai-map-edges">
                {activeEdges.map(({ edge, src, dst }) => {
                  const midX = (src.cx + dst.cx) / 2;
                  const midY = (src.cy + dst.cy) / 2;
                  const simPct = Math.round(Math.min(1, Math.max(0, edge.similarity)) * 100);
                  return (
                    <g key={`${edge.source_path}->${edge.target_path}`}>
                      <line
                        x1={src.cx}
                        y1={src.cy}
                        x2={dst.cx}
                        y2={dst.cy}
                        className="velo-ai-map-edge"
                        strokeOpacity={Math.min(0.92, Math.max(0.28, edge.similarity))}
                        strokeWidth={Math.max(1.2, 2.4 / Math.sqrt(zoom))}
                      />
                      <text
                        x={midX}
                        y={midY - 4 / Math.sqrt(zoom)}
                        className="velo-ai-map-edge-label"
                        fontSize={10 / Math.sqrt(zoom)}
                        textAnchor="middle"
                      >
                        {simPct}%
                      </text>
                    </g>
                  );
                })}
              </g>

              {/* Spatial Region Landmarks */}
              {landmarks.length > 0 && (
                <g className="velo-ai-map-landmarks" aria-hidden="true">
                  {landmarks.map((lm) => (
                    <text
                      key={lm.label}
                      x={lm.cx}
                      y={lm.cy}
                      className="velo-ai-map-landmark"
                      fontSize={12 / Math.pow(zoom, 0.35)}
                    >
                      {lm.label}
                    </text>
                  ))}
                </g>
              )}

              {/* Constellation Nodes */}
              <g className="velo-ai-map-nodes">
                {projectedPoints.map(({ point, cx, cy }) => {
                  const isFocus = focusPath === point.path;
                  const isNeighbor = neighborSimilarityMap.has(point.path);
                  const dimmed = Boolean(focusPath && !isFocus && !isNeighbor);
                  const fill = getDotColor(point);
                  const baseRadius = isFocus ? 9.5 : isNeighbor ? 7 : 5.2;
                  const r = baseRadius / Math.pow(zoom, 0.35);

                  return (
                    <g
                      key={point.path}
                      className={[
                        'velo-ai-map-node',
                        isFocus ? 'is-focus' : '',
                        isNeighbor ? 'is-neighbor' : '',
                        dimmed ? 'is-dimmed' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      transform={`translate(${cx}, ${cy})`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handlePointClick(point);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        handlePointDoubleClick(point);
                      }}
                      onMouseEnter={(e) => {
                        setHovered({ point, clientX: e.clientX, clientY: e.clientY });
                      }}
                      onMouseMove={(e) => {
                        setHovered({ point, clientX: e.clientX, clientY: e.clientY });
                      }}
                      onMouseLeave={() => setHovered(null)}
                    >
                      {(isFocus || isNeighbor) && (
                        <circle
                          r={r + (isFocus ? 6.5 : 4) / Math.pow(zoom, 0.35)}
                          className={`velo-ai-map-node__halo${isFocus ? ' is-focus' : ''}`}
                          fill={fill}
                        />
                      )}
                      <circle
                        r={r}
                        fill={fill}
                        className="velo-ai-map-node__dot"
                      />
                    </g>
                  );
                })}
              </g>
            </g>
          </svg>
        )}

        {!focusPath && points.length > 0 && (
          <div className="velo-ai-map-legend" aria-hidden="true">
            滚轮缩放 · 拖拽平移 · 点击星点查看详情与相似连线
          </div>
        )}

        {neighborStripItems.length > 1 && (
          <div
            className="velo-ai-map-neighbors"
            role="group"
            aria-label="当前焦点及最相似邻近文件"
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
          >
            {neighborStripItems.map((item) => {
              const thumb = neighborThumbnails[item.point.path];
              const simPct =
                item.similarity != null && Number.isFinite(item.similarity)
                  ? Math.round(Math.min(1, Math.max(0, item.similarity)) * 100)
                  : null;
              return (
                <button
                  key={item.point.path}
                  type="button"
                  className={`velo-ai-map-neighbors__tile${item.isFocus ? ' is-focus' : ''}`}
                  title={item.point.filename}
                  aria-label={
                    item.isFocus
                      ? `焦点 ${item.point.filename}`
                      : `查看相似项 ${item.point.filename}`
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    handlePointClick(item.point);
                  }}
                >
                  <span className="velo-ai-map-neighbors__media">
                    {thumb ? (
                      <img src={thumb} alt={item.point.filename} draggable={false} />
                    ) : (
                      <span className="velo-ai-map-neighbors__fallback">
                        {AI_MODALITY_LABELS[item.point.modality]}
                      </span>
                    )}
                    {item.isFocus ? (
                      <span className="velo-ai-map-neighbors__sim">焦点</span>
                    ) : simPct != null ? (
                      <span className="velo-ai-map-neighbors__sim">{simPct}%</span>
                    ) : null}
                  </span>
                  <span className="velo-ai-map-neighbors__name">{item.point.filename}</span>
                </button>
              );
            })}
          </div>
        )}

        {hovered && stageRect && (
          <MapHoverCard
            point={hovered.point}
            similarity={hoveredSim}
            screenX={hoverLocalX}
            screenY={hoverLocalY}
            containerWidth={stageRect.width}
            containerHeight={stageRect.height}
          />
        )}
      </div>
    </div>
  );
}
