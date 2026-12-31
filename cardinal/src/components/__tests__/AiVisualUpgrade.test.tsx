import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_RECENT_QUERIES_STORAGE_KEY,
  AiWorkbenchShell,
} from '../AiWorkbenchShell';
import { clearAiThumbnailCache } from '../../hooks/useAiThumbnails';
import { useAiModule } from '../../hooks/useAiModule';
import {
  AI_LOCAL_STORAGE_ENABLED_KEY,
  DEFAULT_AI_CONFIG,
  type AiConfig,
  type AiModuleStatus,
  type AiSearchHit,
  type AiSearchResponse,
} from '../../types/ai';
import type {
  AiBrowseResponse,
  AiClustersResponse,
  AiLibraryInsights,
  AiVisualMapResponse,
} from '../../types/aiVisual';

const mockInvoke = vi.fn();
const mockListen = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => mockListen(...args),
}));

const enabledConfig: AiConfig = {
  ...DEFAULT_AI_CONFIG,
  enabled: true,
  indexed_folders: ['/Users/demo/Enamel'],
};

const readyStatus: AiModuleStatus = {
  enabled: true,
  text_model_ready: true,
  media_model_ready: true,
  text_model_bytes: 309_855_456,
  media_model_bytes: 554_821_024,
  llama_server_found: true,
  llama_server_path: '/opt/homebrew/bin/llama-server',
  llama_server_version: 'b12774',
  runtime_mode: 'stopped',
  is_downloading: false,
  is_indexing: false,
  is_paused: false,
  current_file: null,
  stats: {
    total_files: 48,
    indexed_files: 46,
    pending_files: 0,
    failed_files: 2,
    vector_count: 112,
    db_size_bytes: 1_024_000,
  },
  folders: [
    {
      path: '/Users/demo/Enamel',
      total_files: 48,
      indexed_files: 46,
      pending_files: 0,
      failed_files: 2,
    },
  ],
};

const sampleHits: AiSearchHit[] = [
  {
    path: '/Users/demo/Enamel/hairpin-blue.webp',
    filename: 'hairpin-blue.webp',
    modality: 'image',
    score: 0.93,
    z_score: 2.1,
    cosine: 0.89,
    match_sources: ['semantic', 'color'],
    excerpt: null,
    loc: null,
    loc_end: null,
    dominant_colors: [
      { hex: '#1A7F8E', l: 49, a: -24, b: -13, ratio: 0.64 },
      { hex: '#D4A438', l: 69, a: 7, b: 56, ratio: 0.22 },
    ],
    modified_ts: 1700000000,
    size_bytes: 420_000,
    width: 1200,
    height: 1200,
  },
  {
    path: '/Users/demo/Enamel/quote.pdf',
    filename: 'quote.pdf',
    modality: 'pdf',
    score: 0.78,
    z_score: 1.4,
    cosine: 0.74,
    match_sources: ['ocr', 'keyword'],
    excerpt: '2026 景泰蓝发簪批量报价单',
    loc: 4,
    loc_end: 4,
    dominant_colors: [],
    modified_ts: 1700001000,
    size_bytes: 850_000,
    width: null,
    height: null,
  },
];

const sampleBrowseResponse: AiBrowseResponse = {
  hits: sampleHits,
  total: 46,
  has_more: true,
  elapsed_ms: 9,
};

const sampleSearchResponse: AiSearchResponse = {
  hits: sampleHits,
  elapsed_ms: 34,
  embed_ms: 21,
  search_ms: 13,
  used_semantic: true,
  used_keyword: true,
  total_vectors: 112,
};

const sampleInsights: AiLibraryInsights = {
  total_files: 48,
  indexed_files: 46,
  failed_files: 2,
  vector_count: 112,
  modality_counts: [
    { modality: 'image', count: 38 },
    { modality: 'pdf', count: 8 },
  ],
  color_cloud: [
    {
      hex: '#1A7F8E',
      label: '孔雀蓝',
      l: 49,
      a: -24,
      b: -13,
      count: 24,
      sample_paths: ['/Users/demo/Enamel/hairpin-blue.webp'],
    },
    {
      hex: '#D4A438',
      label: '鎏金色',
      l: 69,
      a: 7,
      b: 56,
      count: 14,
      sample_paths: ['/Users/demo/Enamel/hairpin-blue.webp'],
    },
  ],
  subfolders: [
    { path: '/Users/demo/Enamel/发簪', name: '发簪', count: 20 },
    { path: '/Users/demo/Enamel/胸针', name: '胸针', count: 18 },
  ],
  recent_failures: [
    {
      path: '/Users/demo/Enamel/corrupt.webp',
      filename: 'corrupt.webp',
      modality: 'image',
      error: 'failed to decode image',
      updated_at: 1700002000,
    },
  ],
};

const sampleClusters: AiClustersResponse = {
  clusters: [
    {
      id: 'c-1',
      title: '孔雀蓝发簪系列',
      avg_similarity: 0.91,
      dominant_colors: [{ hex: '#1A7F8E', l: 49, a: -24, b: -13, ratio: 0.7 }],
      members: [sampleHits[0], { ...sampleHits[0], path: '/Users/demo/Enamel/hairpin-blue-2.webp', filename: 'hairpin-blue-2.webp' }],
    },
  ],
  total_clustered_files: 2,
  total_evaluated_files: 38,
  elapsed_ms: 18,
};

const sampleMap: AiVisualMapResponse = {
  points: [
    {
      path: sampleHits[0].path,
      filename: sampleHits[0].filename,
      modality: 'image',
      x: 0.22,
      y: 0.35,
      primary_hex: '#1A7F8E',
      dominant_colors: sampleHits[0].dominant_colors,
      folder: '/Users/demo/Enamel',
      modified_ts: 1700000000,
      size_bytes: 420_000,
      width: 1200,
      height: 1200,
      excerpt: null,
      similarity_to_focus: 1,
    },
    {
      path: sampleHits[1].path,
      filename: sampleHits[1].filename,
      modality: 'pdf',
      x: 0.78,
      y: 0.65,
      primary_hex: null,
      dominant_colors: [],
      folder: '/Users/demo/Enamel',
      modified_ts: 1700001000,
      size_bytes: 850_000,
      width: null,
      height: null,
      excerpt: sampleHits[1].excerpt,
      similarity_to_focus: 0.71,
    },
  ],
  edges: [
    {
      source_path: sampleHits[0].path,
      target_path: sampleHits[1].path,
      similarity: 0.71,
    },
  ],
  total_candidates: 46,
  elapsed_ms: 12,
};

function ensureLocalStorage(): Storage {
  if (typeof window.localStorage !== 'undefined' && window.localStorage !== null) {
    return window.localStorage;
  }
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: mockStorage,
  });
  return mockStorage;
}

function createBaseHandlers() {
  return {
    onSearch: vi.fn(),
    onBrowseAssets: vi.fn(),
    onRefreshInsights: vi.fn(),
    onLoadClusters: vi.fn(),
    onLoadVisualMap: vi.fn(),
    onRetryFailed: vi.fn(),
    onFindSimilar: vi.fn(),
    onSearchByImageFile: vi.fn(),
    onSearchClipboardImage: vi.fn(),
    onOpenHit: vi.fn(),
    onQuickLook: vi.fn(),
    onCopyImage: vi.fn(),
    onRevealInFinder: vi.fn(),
    onOpenAiSettings: vi.fn(),
    onStartIndex: vi.fn(),
    onPauseIndex: vi.fn(),
    onResumeIndex: vi.fn(),
  };
}

beforeEach(() => {
  mockInvoke.mockReset();
  mockListen.mockReset();
  mockInvoke.mockResolvedValue([]);
  mockListen.mockResolvedValue(() => {});
  clearAiThumbnailCache();
  ensureLocalStorage().clear();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});

describe('AiWorkbenchShell guided setup states', () => {
  it('renders disabled, model-missing, no-folders, and unindexed guided states', () => {
    const handlers = createBaseHandlers();
    const { rerender } = render(
      <AiWorkbenchShell
        config={DEFAULT_AI_CONFIG}
        status={null}
        searchResponse={null}
        isSearching={false}
        {...handlers}
      />,
    );

    expect(screen.getByTestId('ai-empty-disabled')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '前往 AI 设置开启' }));
    expect(handlers.onOpenAiSettings).toHaveBeenCalledTimes(1);

    rerender(
      <AiWorkbenchShell
        config={enabledConfig}
        status={{ ...readyStatus, text_model_ready: false }}
        searchResponse={null}
        isSearching={false}
        {...handlers}
      />,
    );
    expect(screen.getByTestId('ai-empty-model-missing')).toBeInTheDocument();

    rerender(
      <AiWorkbenchShell
        config={{ ...enabledConfig, indexed_folders: [] }}
        status={{
          ...readyStatus,
          stats: { ...readyStatus.stats, indexed_files: 0, total_files: 0, failed_files: 0 },
        }}
        searchResponse={null}
        isSearching={false}
        {...handlers}
      />,
    );
    expect(screen.getByTestId('ai-empty-no-folders')).toBeInTheDocument();

    rerender(
      <AiWorkbenchShell
        config={enabledConfig}
        status={{
          ...readyStatus,
          stats: { ...readyStatus.stats, indexed_files: 0, total_files: 0, failed_files: 0 },
        }}
        searchResponse={null}
        isSearching={false}
        {...handlers}
      />,
    );
    expect(screen.getByTestId('ai-empty-not-indexed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '立即开始建立索引' }));
    expect(handlers.onStartIndex).toHaveBeenCalledTimes(1);
    expect(handlers.onBrowseAssets).not.toHaveBeenCalled();
  });
});

describe('AiWorkbenchShell zero-query live browsing & color cloud', () => {
  it('auto-calls onBrowseAssets and onRefreshInsights on mount and renders gallery cards', async () => {
    const handlers = createBaseHandlers();
    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        isSearching={false}
        {...handlers}
      />,
    );

    await waitFor(() => {
      expect(handlers.onRefreshInsights).toHaveBeenCalledTimes(1);
      expect(handlers.onBrowseAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          modalities: [],
          folders: [],
          color_hex: null,
          sort: 'recent',
          offset: 0,
        }),
      );
    });

    expect(screen.getByTestId('ai-results-grid')).toBeInTheDocument();
    expect(screen.getAllByTestId('ai-gallery-card')).toHaveLength(2);
  });

  it('filters browse results when clicking a real color cloud bubble and retries failed files', async () => {
    const handlers = createBaseHandlers();
    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        isSearching={false}
        {...handlers}
      />,
    );

    // Click real library color cloud bubble
    fireEvent.click(screen.getByLabelText('按主色孔雀蓝筛选（24 项）'));
    await waitFor(() => {
      expect(handlers.onBrowseAssets).toHaveBeenLastCalledWith(
        expect.objectContaining({ color_hex: '#1A7F8E' }),
      );
    });

    // Click failed files warning pill -> expand -> retry
    fireEvent.click(screen.getByRole('button', { name: /2 项失败/ }));
    expect(screen.getByText('corrupt.webp')).toBeInTheDocument();
    expect(screen.getByText('failed to decode image')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试失败项' }));
    expect(handlers.onRetryFailed).toHaveBeenCalledTimes(1);
  });

  it('persists recent AI queries in localStorage and re-runs on click', async () => {
    const handlers = createBaseHandlers();
    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={sampleSearchResponse}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        isSearching={false}
        {...handlers}
      />,
    );

    const input = screen.getByLabelText('AI 多模态语义搜索');
    fireEvent.change(input, { target: { value: '孔雀蓝蝴蝶发簪' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(handlers.onSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: '孔雀蓝蝴蝶发簪' }),
    );
    await waitFor(() => {
      expect(JSON.parse(window.localStorage.getItem(AI_RECENT_QUERIES_STORAGE_KEY) ?? '[]')).toEqual([
        '孔雀蓝蝴蝶发簪',
      ]);
      expect(screen.getByRole('button', { name: '孔雀蓝蝴蝶发簪' })).toBeInTheDocument();
    });
  });
});

describe('AiWorkbenchShell 4 visual view modes & split-pane inspector', () => {
  it('switches cleanly across grid, list, clusters, and 2D semantic map', async () => {
    const handlers = createBaseHandlers();
    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        clustersResponse={sampleClusters}
        visualMapResponse={sampleMap}
        isSearching={false}
        {...handlers}
      />,
    );

    expect(screen.getByTestId('ai-results-grid')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: '详情列表' }));
    expect(screen.getByTestId('ai-results-list')).toBeInTheDocument();
    expect(screen.getAllByTestId('ai-list-row')).toHaveLength(2);

    fireEvent.click(screen.getByRole('tab', { name: '相似款聚类' }));
    await waitFor(() => {
      expect(handlers.onLoadClusters).toHaveBeenCalledWith(
        expect.objectContaining({ threshold: 0.82, min_size: 2 }),
      );
    });
    expect(screen.getByText('孔雀蓝发簪系列')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: '语义星图 (2D)' }));
    await waitFor(() => {
      expect(handlers.onLoadVisualMap).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 600, neighbor_k: 8 }),
      );
    });
    expect(screen.getByRole('img', { name: '2D 语义星图' })).toBeInTheDocument();
  });

  it('opens split-pane inspector, applies color filter from ribbon, handles actions, Space Quick Look & Esc', async () => {
    const handlers = createBaseHandlers();
    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        isSearching={false}
        {...handlers}
      />,
    );

    // Click first gallery card -> opens inspector
    fireEvent.click(screen.getAllByTestId('ai-gallery-card')[0]);
    const inspector = screen.getByTestId('ai-inspector-pane');
    expect(inspector).toBeInTheDocument();
    expect(screen.getByText('主色分布')).toBeInTheDocument();

    // Clicking dominant color swatch inside inspector triggers color filter
    fireEvent.click(screen.getByLabelText('按颜色 #1A7F8E 搜索同色系'));
    await waitFor(() => {
      expect(handlers.onBrowseAssets).toHaveBeenLastCalledWith(
        expect.objectContaining({ color_hex: '#1A7F8E' }),
      );
    });

    // Space opens Quick Look when input not focused
    fireEvent.keyDown(window, { key: ' ' });
    expect(handlers.onQuickLook).toHaveBeenCalledWith(sampleHits[0]);

    // Inspector primary action buttons
    fireEvent.click(screen.getByRole('button', { name: '访达定位' }));
    expect(handlers.onRevealInFinder).toHaveBeenCalledWith(sampleHits[0]);

    // Esc closes inspector
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('ai-inspector-pane')).not.toBeInTheDocument();
  });

  it('switches from clusters/map back to grid when selecting a color swatch, and never steals pointer capture on map node click', async () => {
    const handlers = createBaseHandlers();
    const { container } = render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        clustersResponse={sampleClusters}
        visualMapResponse={sampleMap}
        isSearching={false}
        {...handlers}
      />,
    );

    // 1. Switch to 2D map and verify clicking a map node does NOT capture pointer on stage
    fireEvent.click(screen.getByRole('tab', { name: '语义星图 (2D)' }));
    const stage = container.querySelector('.velo-ai-map-stage') as HTMLDivElement;
    const node = container.querySelector('.velo-ai-map-node') as SVGGElement;
    expect(stage).toBeTruthy();
    expect(node).toBeTruthy();

    const captureSpy = vi.fn();
    stage.setPointerCapture = captureSpy;
    const makePointerEvent = (
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      init: { button?: number; pointerId: number; clientX: number; clientY: number },
    ) => {
      const ev = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: init.button ?? 0,
        clientX: init.clientX,
        clientY: init.clientY,
      });
      Object.defineProperty(ev, 'pointerId', { value: init.pointerId });
      return ev;
    };

    fireEvent(
      node,
      makePointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 100, clientY: 100 }),
    );
    expect(captureSpy).not.toHaveBeenCalled();

    fireEvent.click(node);
    expect(screen.getByTestId('ai-inspector-pane')).toBeInTheDocument();
    fireEvent.doubleClick(node);
    expect(handlers.onOpenHit).toHaveBeenCalledWith(
      expect.objectContaining({ path: sampleHits[0].path }),
    );

    // Dragging empty background past 3px DOES capture pointer for panning
    fireEvent(
      stage,
      makePointerEvent('pointerdown', { button: 0, pointerId: 2, clientX: 50, clientY: 50 }),
    );
    expect(captureSpy).not.toHaveBeenCalled();
    fireEvent(
      stage,
      makePointerEvent('pointermove', { pointerId: 2, clientX: 80, clientY: 70 }),
    );
    expect(captureSpy).toHaveBeenCalledWith(2);
    fireEvent(
      stage,
      makePointerEvent('pointerup', { pointerId: 2, clientX: 80, clientY: 70 }),
    );

    // 2. Selecting a color swatch from Inspector while in map mode switches to grid & triggers browse
    handlers.onBrowseAssets.mockClear();
    fireEvent.click(screen.getByLabelText('按颜色 #1A7F8E 搜索同色系'));
    await waitFor(() => {
      expect(screen.getByTestId('ai-results-grid')).toBeInTheDocument();
      expect(handlers.onBrowseAssets).toHaveBeenCalledWith(
        expect.objectContaining({ color_hex: '#1A7F8E' }),
      );
    });

    // 3. Switch to clusters mode and click color cloud bubble -> switches to grid & triggers browse
    fireEvent.click(screen.getByRole('tab', { name: '相似款聚类' }));
    expect(screen.getByText('孔雀蓝发簪系列')).toBeInTheDocument();
    handlers.onBrowseAssets.mockClear();
    fireEvent.click(screen.getByLabelText('按主色鎏金色筛选（14 项）'));
    await waitFor(() => {
      expect(screen.getByTestId('ai-results-grid')).toBeInTheDocument();
      expect(handlers.onBrowseAssets).toHaveBeenCalledWith(
        expect.objectContaining({ color_hex: '#D4A438' }),
      );
    });
  });
});

describe('useAiModule visual studio IPC wiring & lazy default-OFF guard', () => {
  it('blocks all 5 new visual commands with zero IPC calls when AI is disabled', async () => {
    const { result } = renderHook(() => useAiModule());

    await act(async () => {
      expect(
        await result.current.browseAssets({
          modalities: [],
          folders: [],
          color_hex: null,
          color_tolerance: null,
          sort: 'recent',
          offset: 0,
          limit: 60,
        }),
      ).toBeNull();
      expect(await result.current.getLibraryInsights()).toBeNull();
      expect(
        await result.current.getSimilarClusters({ modalities: [], folders: [] }),
      ).toBeNull();
      expect(
        await result.current.getVisualMap({ modalities: [], folders: [] }),
      ).toBeNull();
      expect(await result.current.retryFailed()).toBe(0);
    });

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockListen).not.toHaveBeenCalled();
  });

  it('invokes exact ai_* visual commands when enabled', async () => {
    window.localStorage.setItem(AI_LOCAL_STORAGE_ENABLED_KEY, 'true');
    mockInvoke.mockImplementation((cmd: string) => {
      switch (cmd) {
        case 'ai_get_config':
          return Promise.resolve(enabledConfig);
        case 'ai_get_status':
          return Promise.resolve(readyStatus);
        case 'ai_browse_assets':
          return Promise.resolve(sampleBrowseResponse);
        case 'ai_get_library_insights':
          return Promise.resolve(sampleInsights);
        case 'ai_get_similar_clusters':
          return Promise.resolve(sampleClusters);
        case 'ai_get_visual_map':
          return Promise.resolve(sampleMap);
        case 'ai_retry_failed':
          return Promise.resolve(2);
        default:
          return Promise.resolve(null);
      }
    });

    const { result } = renderHook(() => useAiModule());
    await waitFor(() => expect(result.current.status?.enabled).toBe(true));

    await act(async () => {
      await result.current.browseAssets({
        modalities: ['image'],
        folders: [],
        color_hex: '#1A7F8E',
        color_tolerance: 24,
        sort: 'recent',
        offset: 0,
        limit: 60,
      });
      await result.current.getLibraryInsights();
      await result.current.getSimilarClusters({ threshold: 0.82, modalities: [], folders: [] });
      await result.current.getVisualMap({ limit: 600, modalities: [], folders: [] });
      const reset = await result.current.retryFailed();
      expect(reset).toBe(2);
    });

    expect(mockInvoke).toHaveBeenCalledWith('ai_browse_assets', {
      request: expect.objectContaining({ color_hex: '#1A7F8E', sort: 'recent' }),
    });
    expect(mockInvoke).toHaveBeenCalledWith('ai_get_library_insights');
    expect(mockInvoke).toHaveBeenCalledWith('ai_get_similar_clusters', {
      request: expect.objectContaining({ threshold: 0.82 }),
    });
    expect(mockInvoke).toHaveBeenCalledWith('ai_get_visual_map', {
      request: expect.objectContaining({ limit: 600 }),
    });
    expect(mockInvoke).toHaveBeenCalledWith('ai_retry_failed');
    expect(result.current.browseResponse?.total).toBe(46);
    expect(result.current.insights?.color_cloud).toHaveLength(2);
    expect(result.current.clustersResponse?.clusters).toHaveLength(1);
    expect(result.current.visualMapResponse?.points).toHaveLength(2);
  });

  it('folds weak semantic matches, highlights matched terms, saves inspector annotations, and opens side-by-side compare modal', async () => {
    const handlers = createBaseHandlers();
    const onSaveAnnotation = vi.fn();
    const onBatchAddTag = vi.fn().mockResolvedValue(2);

    const searchWithWeakTail = {
      hits: sampleHits,
      strong_count: 1,
      matched_terms: ['hairpin', '发簪'],
      elapsed_ms: 14,
      embed_ms: 9,
      search_ms: 5,
      used_semantic: true,
      used_keyword: true,
      total_vectors: 100,
    };

    const { container } = render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={searchWithWeakTail}
        browseResponse={sampleBrowseResponse}
        insights={{
          ...sampleInsights,
          top_tags: [{ tag: '掐丝珐琅', count: 5 }],
          starred_count: 2,
        }}
        isSearching={false}
        initialQuery="发簪"
        onSaveAnnotation={onSaveAnnotation}
        onBatchAddTag={onBatchAddTag}
        {...handlers}
      />,
    );

    // 1. Weak-match folding: initially shows only 1 strong hit + fold button
    expect(screen.getAllByTestId('ai-gallery-card')).toHaveLength(1);
    const foldBtn = screen.getByTestId('ai-weak-fold-btn');
    expect(foldBtn).toHaveTextContent('展开 1 条弱相关结果');

    // Matched term highlighted via <mark>
    const marks = container.querySelectorAll('mark.velo-ai-highlight');
    expect(marks.length).toBeGreaterThan(0);

    // Expand weak tail -> 2 cards visible
    fireEvent.click(foldBtn);
    expect(screen.getAllByTestId('ai-gallery-card')).toHaveLength(2);

    // 2. Open Inspector, toggle star & add craft tag back-to-back -> serialized queue preserves star!
    fireEvent.click(screen.getAllByTestId('ai-gallery-card')[0]);
    expect(screen.getByTestId('ai-inspector-pane')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('收藏素材'));
    const tagInput = screen.getByLabelText('添加自定义标签');
    fireEvent.change(tagInput, { target: { value: 'SKU-A102' } });
    fireEvent.keyDown(tagInput, { key: 'Enter' });

    await waitFor(() => {
      expect(onSaveAnnotation).toHaveBeenNthCalledWith(1, sampleHits[0].path, {
        tags: [],
        note: null,
        starred: true,
      });
      expect(onSaveAnnotation).toHaveBeenNthCalledWith(2, sampleHits[0].path, {
        tags: ['SKU-A102'],
        note: null,
        starred: true,
      });
    });

    // 3. Multi-select 2 cards -> Batch bar -> Batch tag + Side-by-Side Compare Modal
    fireEvent.click(screen.getByLabelText(`多选 ${sampleHits[0].filename}`));
    fireEvent.click(screen.getByLabelText(`多选 ${sampleHits[1].filename}`));
    expect(screen.getByTestId('ai-batch-bar')).toHaveTextContent('已选 2 项');

    const batchTagInput = screen.getByLabelText('批量添加标签');
    fireEvent.change(batchTagInput, { target: { value: '2026新品' } });
    fireEvent.click(screen.getByRole('button', { name: '打标签' }));
    await waitFor(() => {
      expect(onBatchAddTag).toHaveBeenCalledWith(
        [sampleHits[0].path, sampleHits[1].path],
        '2026新品',
      );
    });

    // Open side-by-side compare modal: Space / ArrowDown must NOT bleed through,
    // and Escape closes ONLY the compare modal while keeping Inspector open.
    fireEvent.click(screen.getByRole('button', { name: /并排对比/ }));
    expect(screen.getByTestId('ai-compare-modal')).toBeInTheDocument();

    handlers.onQuickLook.mockClear();
    fireEvent.keyDown(window, { key: ' ' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(handlers.onQuickLook).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('ai-compare-modal')).not.toBeInTheDocument();
    expect(screen.getByTestId('ai-inspector-pane')).toBeInTheDocument();
  });

  it('blurs & saves unsaved inspector note on Escape, does not show saved badge on failure, and keeps arrow nav within visibleHits', async () => {
    const handlers = createBaseHandlers();
    const onSaveAnnotation = vi.fn().mockResolvedValue(true);

    const searchWithWeakTail: AiSearchResponse = {
      hits: sampleHits,
      strong_count: 1,
      matched_terms: ['hairpin'],
      elapsed_ms: 10,
      embed_ms: 5,
      search_ms: 5,
      used_semantic: true,
      used_keyword: false,
      total_vectors: 100,
    };

    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={searchWithWeakTail}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        isSearching={false}
        initialQuery="hairpin"
        onSaveAnnotation={onSaveAnnotation}
        {...handlers}
      />,
    );

    // Select the single visible strong hit; ArrowRight must wrap within visibleHits (never select folded quote.pdf).
    fireEvent.click(screen.getAllByTestId('ai-gallery-card')[0]);
    expect(screen.getByTestId('ai-inspector-pane')).toHaveTextContent('hairpin-blue.webp');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByTestId('ai-inspector-pane')).toHaveTextContent('hairpin-blue.webp');

    // Type note, press Escape while focused -> blurs textarea (triggers save) & keeps Inspector open!
    const noteBox = screen.getByLabelText('工艺与款号备注') as HTMLTextAreaElement;
    noteBox.focus();
    fireEvent.change(noteBox, { target: { value: '蓝釉蝴蝶款' } });
    fireEvent.keyDown(noteBox, { key: 'Escape' });
    expect(screen.getByTestId('ai-inspector-pane')).toBeInTheDocument();
    await waitFor(() => {
      expect(onSaveAnnotation).toHaveBeenCalledWith(sampleHits[0].path, {
        tags: [],
        note: '蓝釉蝴蝶款',
        starred: false,
      });
      expect(screen.getByText('已入库')).toBeInTheDocument();
    });

    // Second Escape (now unfocused) closes Inspector cleanly.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('ai-inspector-pane')).not.toBeInTheDocument();

    // Failed save (returning false) must NOT show "已入库" and reverts optimistic star.
    onSaveAnnotation.mockResolvedValueOnce(false);
    fireEvent.click(screen.getAllByTestId('ai-gallery-card')[0]);
    fireEvent.click(screen.getByLabelText('收藏素材'));
    await waitFor(() => {
      expect(onSaveAnnotation).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText('已入库')).not.toBeInTheDocument();
    expect(screen.getByLabelText('收藏素材')).toHaveAttribute('aria-pressed', 'false');
  });

  it('syncs setAnnotation and batchAddTag across clustersResponse and visualMapResponse', async () => {
    window.localStorage.setItem(AI_LOCAL_STORAGE_ENABLED_KEY, 'true');
    mockInvoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'ai_get_config':
          return Promise.resolve(enabledConfig);
        case 'ai_get_status':
          return Promise.resolve(readyStatus);
        case 'ai_get_similar_clusters':
          return Promise.resolve(sampleClusters);
        case 'ai_get_visual_map':
          return Promise.resolve(sampleMap);
        case 'ai_get_library_insights':
          return Promise.resolve(sampleInsights);
        case 'ai_set_annotation':
          return Promise.resolve({
            path: args?.path,
            tags: args?.tags,
            note: args?.note,
            starred: args?.starred,
            updated_at: 1700009999,
          });
        case 'ai_batch_add_tag':
          return Promise.resolve(1);
        default:
          return Promise.resolve(null);
      }
    });

    const { result } = renderHook(() => useAiModule());
    await waitFor(() => expect(result.current.status?.enabled).toBe(true));

    await act(async () => {
      await result.current.getSimilarClusters({ threshold: 0.82, modalities: [], folders: [] });
      await result.current.getVisualMap({ limit: 600, modalities: [], folders: [] });
    });

    await act(async () => {
      await result.current.setAnnotation(sampleHits[0].path, {
        tags: ['掐丝珐琅'],
        note: '主推样品',
        starred: true,
      });
    });

    expect(result.current.clustersResponse?.clusters[0].members[0]).toEqual(
      expect.objectContaining({
        tags: ['掐丝珐琅'],
        note: '主推样品',
        starred: true,
      }),
    );
    expect(result.current.visualMapResponse?.points[0]).toEqual(
      expect.objectContaining({
        tags: ['掐丝珐琅'],
        note: '主推样品',
        starred: true,
      }),
    );

    await act(async () => {
      await result.current.batchAddTag([sampleHits[0].path], '爆款');
    });

    expect(result.current.clustersResponse?.clusters[0].members[0].tags).toEqual([
      '掐丝珐琅',
      '爆款',
    ]);
    expect(result.current.visualMapResponse?.points[0].tags).toEqual(['掐丝珐琅', '爆款']);
  });

  it('collapses overview into a single compact row in search mode, expands folders on toggle, and renders modality counts in top bar', () => {
    const handlers = createBaseHandlers();
    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={sampleSearchResponse}
        browseResponse={sampleBrowseResponse}
        insights={{
          ...sampleInsights,
          top_tags: [{ tag: '掐丝珐琅', count: 5 }],
          starred_count: 2,
        }}
        isSearching={false}
        initialQuery="发簪"
        {...handlers}
      />,
    );

    const overview = screen.getByLabelText('AI 图库概览');
    expect(overview).toHaveClass('velo-ai-overview--compact');
    expect(screen.queryByRole('group', { name: '目录与标签快速筛选' })).not.toBeInTheDocument();

    // Expand folders & tags strip
    fireEvent.click(screen.getByRole('button', { name: '目录与标签 ▾' }));
    expect(overview).not.toHaveClass('velo-ai-overview--compact');
    expect(screen.getByRole('group', { name: '目录与标签快速筛选' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收起筛选 ▴' })).toBeInTheDocument();

    // Modality counts integrated into single top modality pill bar
    const modalityGroup = screen.getByRole('group', { name: '文件模态筛选' });
    expect(modalityGroup).toHaveTextContent('全部');
    expect(modalityGroup).toHaveTextContent('46');
    expect(modalityGroup).toHaveTextContent('图片');
    expect(modalityGroup).toHaveTextContent('38');
    expect(modalityGroup).toHaveTextContent('PDF');
    expect(modalityGroup).toHaveTextContent('8');

    // Only ONE color bar exists (live color cloud), no duplicate static presets
    expect(screen.getByRole('group', { name: '图库高频主色云' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '主色色卡筛选' })).not.toBeInTheDocument();

    // Honest match tier badges rendered in search mode
    expect(screen.getByText('高度匹配')).toBeInTheDocument();
    expect(screen.getByText('强相关')).toBeInTheDocument();
  });

  it('supports 1-click gallery card star toggle, Inspector 看同目录 folder filter, and Compare Modal star toggle', async () => {
    const handlers = createBaseHandlers();
    const onSaveAnnotation = vi.fn().mockResolvedValue(true);

    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        isSearching={false}
        onSaveAnnotation={onSaveAnnotation}
        {...handlers}
      />,
    );

    // 1. 1-click star toggle directly on gallery card without opening Inspector
    fireEvent.click(screen.getByLabelText(`收藏 ${sampleHits[0].filename}`));
    await waitFor(() => {
      expect(onSaveAnnotation).toHaveBeenCalledWith(sampleHits[0].path, {
        tags: [],
        note: null,
        starred: true,
      });
    });
    expect(screen.queryByTestId('ai-inspector-pane')).not.toBeInTheDocument();

    // 2. Open Inspector & click 看同目录 -> filters browse to parent folder
    fireEvent.click(screen.getAllByTestId('ai-gallery-card')[0]);
    expect(screen.getByTestId('ai-inspector-pane')).toBeInTheDocument();
    handlers.onBrowseAssets.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '看同目录' }));
    await waitFor(() => {
      expect(handlers.onBrowseAssets).toHaveBeenCalledWith(
        expect.objectContaining({ folders: ['/Users/demo/Enamel'] }),
      );
    });

    // 3. Multi-select both items, open Compare Modal, and star second item directly inside modal
    fireEvent.click(screen.getByLabelText(`多选 ${sampleHits[0].filename}`));
    fireEvent.click(screen.getByLabelText(`多选 ${sampleHits[1].filename}`));
    fireEvent.click(screen.getByRole('button', { name: /并排对比/ }));
    const modal = screen.getByTestId('ai-compare-modal');
    expect(modal).toBeInTheDocument();

    const modalStarBtn = modal.querySelector(
      `button[aria-label="收藏 ${sampleHits[1].filename}"]`,
    ) as HTMLButtonElement;
    expect(modalStarBtn).toBeTruthy();
    fireEvent.click(modalStarBtn);
    await waitFor(() => {
      expect(onSaveAnnotation).toHaveBeenCalledWith(sampleHits[1].path, {
        tags: [],
        note: null,
        starred: true,
      });
    });
  });

  it('closes image-to-image dropzone cleanly via × button', () => {
    const handlers = createBaseHandlers();
    render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        isSearching={false}
        {...handlers}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '以图搜图' }));
    expect(screen.getByTestId('ai-image-dropzone')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '收起以图搜图' }));
    expect(screen.queryByTestId('ai-image-dropzone')).not.toBeInTheDocument();
  });

  it('opens Compare Modal directly from a cluster card and shows focused neighbor strip on 2D map', () => {
    const handlers = createBaseHandlers();
    const { container } = render(
      <AiWorkbenchShell
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        browseResponse={sampleBrowseResponse}
        insights={sampleInsights}
        clustersResponse={sampleClusters}
        visualMapResponse={sampleMap}
        isSearching={false}
        {...handlers}
      />,
    );

    // 1. Clusters view -> click "并排对比" -> opens Compare Modal with cluster members
    fireEvent.click(screen.getByRole('tab', { name: '相似款聚类' }));
    const compareBtn = screen.getByRole('button', { name: '并排对比' });
    fireEvent.click(compareBtn);
    const modal = screen.getByTestId('ai-compare-modal');
    expect(modal).toBeInTheDocument();
    expect(modal).toHaveTextContent('hairpin-blue.webp');
    expect(modal).toHaveTextContent('hairpin-blue-2.webp');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('ai-compare-modal')).not.toBeInTheDocument();

    // 2. 2D Map view -> shows floating hint before focus, and neighbor strip after focusing a node
    fireEvent.click(screen.getByRole('tab', { name: '语义星图 (2D)' }));
    expect(container.querySelector('.velo-ai-map-legend')).toBeInTheDocument();
    const node = container.querySelector('.velo-ai-map-node') as SVGGElement;
    expect(node).toBeTruthy();
    fireEvent.click(node);
    expect(container.querySelector('.velo-ai-map-neighbors')).toBeInTheDocument();
  });
});
