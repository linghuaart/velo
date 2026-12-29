import { fireEvent, render, renderHook, screen, waitFor, act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiSettingsSection } from '../AiSettingsSection';
import { AiSearchPanel } from '../AiSearchPanel';
import { useAiModule } from '../../hooks/useAiModule';
import {
  AI_COLOR_PRESETS,
  AI_LOCAL_STORAGE_ENABLED_KEY,
  DEFAULT_AI_CONFIG,
  type AiConfig,
  type AiDownloadProgress,
  type AiModuleStatus,
  type AiSearchHit,
  type AiSearchResponse,
} from '../../types/ai';

const mockInvoke = vi.fn();
const mockListen = vi.fn();
const mockConvertFileSrc = vi.fn((path: string) => `asset://localhost/${encodeURIComponent(path)}`);

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
  convertFileSrc: (path: string) => mockConvertFileSrc(path),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => mockListen(...args),
}));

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
    total_files: 120,
    indexed_files: 120,
    pending_files: 0,
    failed_files: 0,
    vector_count: 340,
    db_size_bytes: 2_048_000,
  },
  folders: [
    {
      path: '/Users/demo/Enamel',
      total_files: 120,
      indexed_files: 120,
      pending_files: 0,
      failed_files: 0,
    },
  ],
};

const enabledConfig: AiConfig = {
  ...DEFAULT_AI_CONFIG,
  enabled: true,
  indexed_folders: ['/Users/demo/Enamel'],
};

const sampleHits: AiSearchHit[] = [
  {
    path: '/Users/demo/Enamel/butterfly-earring.jpg',
    filename: 'butterfly-earring.jpg',
    modality: 'image',
    score: 0.94,
    z_score: 2.3,
    cosine: 0.87,
    match_sources: ['semantic', 'color'],
    excerpt: null,
    loc: null,
    loc_end: null,
    dominant_colors: [
      { hex: '#1A7F8E', l: 49, a: -24, b: -13, ratio: 0.62 },
      { hex: '#D4A438', l: 69, a: 7, b: 56, ratio: 0.2 },
    ],
    modified_ts: 1700000000,
    size_bytes: 420_000,
    width: 1200,
    height: 1200,
  },
  {
    path: '/Users/demo/Docs/quote.pdf',
    filename: 'quote.pdf',
    modality: 'pdf',
    score: 0.81,
    z_score: 1.7,
    cosine: 0.72,
    match_sources: ['ocr', 'keyword'],
    excerpt: '2026 Q4 景泰蓝耳钉报价单，单价 128 元',
    loc: 3,
    loc_end: 3,
    dominant_colors: [],
    modified_ts: 1700001000,
    size_bytes: 980_000,
    width: null,
    height: null,
  },
  {
    path: '/Users/demo/Podcast/sleep.mp3',
    filename: 'sleep.mp3',
    modality: 'audio',
    score: 0.76,
    z_score: 1.3,
    cosine: 0.68,
    match_sources: ['semantic'],
    excerpt: '讨论深度睡眠与蓝光抑制的片段',
    loc: 85,
    loc_end: 115,
    dominant_colors: [],
    modified_ts: 1700002000,
    size_bytes: 12_500_000,
    width: null,
    height: null,
  },
];

const sampleResponse: AiSearchResponse = {
  hits: sampleHits,
  elapsed_ms: 42,
  embed_ms: 28,
  search_ms: 14,
  used_semantic: true,
  used_keyword: true,
  total_vectors: 340,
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

beforeEach(() => {
  mockInvoke.mockReset();
  mockListen.mockReset();
  mockConvertFileSrc.mockClear();
  ensureLocalStorage().clear();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});

describe('useAiModule zero-IPC default-OFF discipline', () => {
  it('performs zero invoke/listen calls when disabled by default', () => {
    const { result } = renderHook(() => useAiModule());

    expect(result.current.config.enabled).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockListen).not.toHaveBeenCalled();
  });

  it('registers event listeners and loads status only when enabled', async () => {
    window.localStorage.setItem(AI_LOCAL_STORAGE_ENABLED_KEY, 'true');
    const unlistenDownload = vi.fn();
    const unlistenIndex = vi.fn();
    mockListen
      .mockResolvedValueOnce(unlistenDownload)
      .mockResolvedValueOnce(unlistenIndex);
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === 'ai_get_config') return Promise.resolve(enabledConfig);
      if (cmd === 'ai_get_status') return Promise.resolve(readyStatus);
      if (cmd === 'ai_set_config') {
        return Promise.resolve({ ...enabledConfig, enabled: false });
      }
      return Promise.resolve(undefined);
    });

    const { result } = renderHook(() => useAiModule());

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('ai_get_config');
      expect(mockInvoke).toHaveBeenCalledWith('ai_get_status');
      expect(mockListen).toHaveBeenCalledWith('ai:download_progress', expect.any(Function));
      expect(mockListen).toHaveBeenCalledWith('ai:index_progress', expect.any(Function));
    });

    await act(async () => {
      await result.current.setEnabled(false);
    });

    expect(window.localStorage.getItem(AI_LOCAL_STORAGE_ENABLED_KEY)).toBe('false');
    await waitFor(() => {
      expect(unlistenDownload).toHaveBeenCalledTimes(1);
      expect(unlistenIndex).toHaveBeenCalledTimes(1);
    });
  });
});

describe('AiSettingsSection', () => {
  const baseHandlers = () => ({
    onToggleEnabled: vi.fn(),
    onUpdateConfig: vi.fn(),
    onRefreshStatus: vi.fn(),
    onDownloadModels: vi.fn(),
    onCancelDownload: vi.fn(),
    onDeleteModels: vi.fn(),
    onPickFolders: vi.fn().mockResolvedValue(['/Users/demo/NewFolder']),
    onStartIndex: vi.fn(),
    onPauseIndex: vi.fn(),
    onResumeIndex: vi.fn(),
    onCancelIndex: vi.fn(),
    onClearIndex: vi.fn(),
  });

  it('shows default-OFF badge and dormant note when disabled', () => {
    const handlers = baseHandlers();
    render(
      <AiSettingsSection
        config={DEFAULT_AI_CONFIG}
        status={null}
        downloadProgress={null}
        indexProgress={null}
        {...handlers}
      />,
    );

    expect(screen.getByText(/默认关闭 · 零内存开销 · 不影响 9ms 极速搜索/)).toBeInTheDocument();
    expect(screen.getByTestId('ai-disabled-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('启用 AI 多模态语义扩展（EmbeddingGemma 2）'));
    expect(handlers.onToggleEnabled).toHaveBeenCalledWith(true);
  });

  it('supports mirror switching, brew hint when missing, and model download/cancel', () => {
    const handlers = baseHandlers();
    const missingStatus: AiModuleStatus = {
      ...readyStatus,
      llama_server_found: false,
      llama_server_path: null,
      llama_server_version: null,
      text_model_ready: false,
      media_model_ready: false,
    };

    const { rerender } = render(
      <AiSettingsSection
        config={enabledConfig}
        status={missingStatus}
        downloadProgress={null}
        indexProgress={null}
        {...handlers}
      />,
    );

    expect(screen.getByText('brew install llama.cpp')).toBeInTheDocument();

    fireEvent.click(screen.getByText('国内镜像 (hf-mirror)'));
    expect(handlers.onUpdateConfig).toHaveBeenCalledWith({ mirror: 'hf_mirror' });

    fireEvent.click(screen.getByText('一键下载模型'));
    expect(handlers.onDownloadModels).toHaveBeenCalledWith({
      mirror: 'huggingface',
      includeMedia: true,
    });

    const activeDownload: AiDownloadProgress = {
      file_name: 'embeddinggemma-2-Q8_0.gguf',
      downloaded_bytes: 155_000_000,
      total_bytes: 310_000_000,
      overall_downloaded: 155_000_000,
      overall_total: 864_000_000,
      speed_bps: 18_500_000,
      stage: '下载文本模型',
      done: false,
      error: null,
    };

    rerender(
      <AiSettingsSection
        config={{ ...enabledConfig, mirror: 'hf_mirror' }}
        status={{ ...missingStatus, is_downloading: true }}
        downloadProgress={activeDownload}
        indexProgress={null}
        {...handlers}
      />,
    );

    expect(screen.getByTestId('ai-download-progress')).toBeInTheDocument();
    fireEvent.click(screen.getByText('取消下载'));
    expect(handlers.onCancelDownload).toHaveBeenCalledTimes(1);
  });

  it('requires two-step confirm before deleting models and switches MRL dimension', () => {
    const handlers = baseHandlers();
    render(
      <AiSettingsSection
        config={enabledConfig}
        status={readyStatus}
        downloadProgress={null}
        indexProgress={null}
        {...handlers}
      />,
    );

    fireEvent.click(screen.getByText('删除本地模型'));
    expect(handlers.onDeleteModels).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('确认删除模型'));
    expect(handlers.onDeleteModels).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('512d'));
    expect(handlers.onUpdateConfig).toHaveBeenCalledWith({ mrl_dim: 512 });

    fireEvent.click(screen.getByLabelText('移除目录 /Users/demo/Enamel'));
    expect(handlers.onUpdateConfig).toHaveBeenCalledWith({ indexed_folders: [] });
  });
});

describe('AiSearchPanel', () => {
  const baseHandlers = () => ({
    onSearch: vi.fn(),
    onFindSimilar: vi.fn(),
    onSearchByImageFile: vi.fn(),
    onSearchClipboardImage: vi.fn(),
    onOpenHit: vi.fn(),
    onCopyImage: vi.fn(),
    onRevealInFinder: vi.fn(),
    onOpenAiSettings: vi.fn(),
  });

  it('renders guided empty states when disabled or model missing', () => {
    const handlers = baseHandlers();
    const { rerender } = render(
      <AiSearchPanel
        config={DEFAULT_AI_CONFIG}
        status={null}
        searchResponse={null}
        isSearching={false}
        {...handlers}
      />,
    );

    expect(screen.getByTestId('ai-empty-disabled')).toBeInTheDocument();
    fireEvent.click(screen.getByText('前往 AI 设置开启'));
    expect(handlers.onOpenAiSettings).toHaveBeenCalledTimes(1);

    rerender(
      <AiSearchPanel
        config={enabledConfig}
        status={{ ...readyStatus, text_model_ready: false }}
        searchResponse={null}
        isSearching={false}
        {...handlers}
      />,
    );

    expect(screen.getByTestId('ai-empty-model-missing')).toBeInTheDocument();
    fireEvent.click(screen.getByText('前往下载模型'));
    expect(handlers.onOpenAiSettings).toHaveBeenCalledTimes(2);
  });

  it('supports standalone color swatch search and modality filtering', () => {
    const handlers = baseHandlers();
    render(
      <AiSearchPanel
        config={enabledConfig}
        status={readyStatus}
        searchResponse={null}
        isSearching={false}
        {...handlers}
      />,
    );

    const peacock = AI_COLOR_PRESETS[0];
    fireEvent.click(screen.getByLabelText(`${peacock.label} ${peacock.hex}`));

    expect(handlers.onSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '',
        color_hex: '#1A7F8E',
        color_tolerance: 24,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '图片' }));
    expect(handlers.onSearch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        modalities: ['image'],
        color_hex: '#1A7F8E',
      }),
    );

    fireEvent.change(screen.getByLabelText('AI 多模态语义搜索'), {
      target: { value: '蝴蝶珐琅耳钉' },
    });
    fireEvent.keyDown(screen.getByLabelText('AI 多模态语义搜索'), { key: 'Enter' });

    expect(handlers.onSearch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        query: '蝴蝶珐琅耳钉',
        modalities: ['image'],
        color_hex: '#1A7F8E',
      }),
    );
  });

  it('handles clipboard image search, findSimilar, view toggle, and result actions', () => {
    const handlers = baseHandlers();
    render(
      <AiSearchPanel
        config={enabledConfig}
        status={readyStatus}
        searchResponse={sampleResponse}
        isSearching={false}
        {...handlers}
      />,
    );

    // Badges rendered properly
    expect(screen.getByText('画面语义')).toBeInTheDocument();
    expect(screen.getByText('主色匹配')).toBeInTheDocument();
    expect(screen.getByText('OCR 文字')).toBeInTheDocument();
    expect(screen.getByText('第 3 页')).toBeInTheDocument();
    expect(screen.getByText('01:25')).toBeInTheDocument();

    // Clipboard image search
    fireEvent.click(screen.getByText('粘贴剪贴板图片'));
    expect(handlers.onSearchClipboardImage).toHaveBeenCalledWith({
      colorHex: null,
      limit: 60,
    });

    // Reference image upload
    const file = new File(['fake-png'], 'ref.png', { type: 'image/png' });
    const fileInput = screen.getByLabelText('上传参考图片文件');
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(handlers.onSearchByImageFile).toHaveBeenCalledWith(
      file,
      expect.objectContaining({ modalities: ['image'], limit: 60 }),
    );

    // Hit actions
    const similarBtns = screen.getAllByText('找相似款');
    fireEvent.click(similarBtns[0]);
    expect(handlers.onFindSimilar).toHaveBeenCalledWith(sampleHits[0].path, {
      colorHex: null,
      limit: 60,
    });
    expect(screen.getByTestId('ai-active-ref-chip')).toHaveTextContent('butterfly-earring.jpg');

    fireEvent.click(screen.getByText('复制图片'));
    expect(handlers.onCopyImage).toHaveBeenCalledWith(sampleHits[0]);

    const openBtns = screen.getAllByText('打开/跳页');
    fireEvent.click(openBtns[1]);
    expect(handlers.onOpenHit).toHaveBeenCalledWith(sampleHits[1]);

    const revealBtns = screen.getAllByText('访达定位');
    fireEvent.click(revealBtns[2]);
    expect(handlers.onRevealInFinder).toHaveBeenCalledWith(sampleHits[2]);

    // Grid <-> List toggle
    fireEvent.click(screen.getByRole('button', { name: '列表' }));
    expect(screen.getByTestId('ai-results-list')).toBeInTheDocument();
  });

  it('supports manual download links, local .gguf import, and opening models folder', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onImportModels = vi.fn().mockResolvedValue({
      cancelled: false,
      imported_text: true,
      imported_media: false,
      imported_files: ['embeddinggemma-2-Q8_0.gguf'],
      errors: [],
      models_dir: '/Users/test/Library/Application Support/com.velo.search/ai/models',
    });
    const onOpenModelsDir = vi.fn().mockResolvedValue('/tmp/models');

    render(
      <AiSettingsSection
        config={{ ...enabledConfig, mirror: 'hf_mirror' }}
        status={{ ...readyStatus, text_model_ready: false, media_model_ready: false }}
        downloadProgress={null}
        indexProgress={null}
        onToggleEnabled={vi.fn()}
        onUpdateConfig={vi.fn()}
        onDownloadModels={vi.fn()}
        onCancelDownload={vi.fn()}
        onDeleteModels={vi.fn()}
        onImportModels={onImportModels}
        onOpenModelsDir={onOpenModelsDir}
        onPickFolders={vi.fn().mockResolvedValue([])}
        onStartIndex={vi.fn()}
        onPauseIndex={vi.fn()}
        onResumeIndex={vi.fn()}
        onCancelIndex={vi.fn()}
        onClearIndex={vi.fn()}
      />,
    );

    const copyBtns = screen.getAllByText('复制直链');
    expect(copyBtns.length).toBe(2);
    fireEvent.click(copyBtns[0]);
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('https://hf-mirror.com/ggml-org/embeddinggemma-2-GGUF/resolve/'),
    );

    fireEvent.click(screen.getByText('打开模型目录'));
    expect(onOpenModelsDir).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('导入本地模型 (.gguf)'));
    await waitFor(() => {
      expect(onImportModels).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status')).toHaveTextContent('embeddinggemma-2-Q8_0.gguf');
    });
  });
});
