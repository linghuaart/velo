import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  AI_EVENTS,
  AI_LOCAL_STORAGE_ENABLED_KEY,
  DEFAULT_AI_CONFIG,
  createEmptyAiSearchRequest,
  type AiConfig,
  type AiDownloadProgress,
  type AiImportModelsResult,
  type AiIndexProgress,
  type AiModuleStatus,
  type AiSearchHit,
  type AiSearchRequest,
  type AiSearchResponse,
  type FileAnnotation,
  type FileModality,
  type ModelMirror,
  type TagCount,
} from '../types/ai';
import type {
  AiBrowseRequest,
  AiBrowseResponse,
  AiClusterRequest,
  AiClustersResponse,
  AiLibraryInsights,
  AiVisualMapRequest,
  AiVisualMapResponse,
} from '../types/aiVisual';

const STATUS_POLL_INTERVAL_MS = 2500;

export function isTauriRuntime(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const win = window as unknown as Record<string, unknown>;
  return Boolean(win.__TAURI_INTERNALS__ || win.__TAURI__);
}

function readPersistedEnabledFlag(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return false;
    }
    return window.localStorage.getItem(AI_LOCAL_STORAGE_ENABLED_KEY) === 'true';
  } catch {
    return false;
  }
}

function writePersistedEnabledFlag(enabled: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(AI_LOCAL_STORAGE_ENABLED_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

function toErrorMessage(err: unknown, fallback = 'AI 操作失败'): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  if (typeof err === 'string' && err.trim().length > 0) {
    return err;
  }
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg;
    }
  }
  return fallback;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取所选图片文件'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export type UseAiModuleOptions = {
  /** Override Tauri runtime detection (useful in tests). */
  isTauriOverride?: boolean;
};

export type UseAiModuleResult = {
  config: AiConfig;
  status: AiModuleStatus | null;
  downloadProgress: AiDownloadProgress | null;
  indexProgress: AiIndexProgress | null;
  searchResponse: AiSearchResponse | null;
  browseResponse: AiBrowseResponse | null;
  insights: AiLibraryInsights | null;
  clustersResponse: AiClustersResponse | null;
  visualMapResponse: AiVisualMapResponse | null;
  isSearching: boolean;
  isBrowsing: boolean;
  isLoadingInsights: boolean;
  isLoadingClusters: boolean;
  isLoadingMap: boolean;
  isRetryingFailed: boolean;
  isLoadingConfig: boolean;
  isLoadingStatus: boolean;
  error: string | null;
  isTauri: boolean;
  clearError: () => void;
  refreshConfig: () => Promise<AiConfig>;
  updateConfig: (patch: Partial<AiConfig>) => Promise<AiConfig>;
  setEnabled: (enabled: boolean) => Promise<AiConfig>;
  refreshStatus: () => Promise<AiModuleStatus | null>;
  downloadModels: (options?: { mirror?: ModelMirror; includeMedia?: boolean }) => Promise<void>;
  cancelDownload: () => Promise<void>;
  deleteModels: () => Promise<void>;
  importModels: () => Promise<AiImportModelsResult | null>;
  openModelsDir: () => Promise<string | null>;
  pickFolders: () => Promise<string[]>;
  addIndexedFolders: (folders: string[]) => Promise<AiConfig>;
  removeIndexedFolder: (folder: string) => Promise<AiConfig>;
  addCodeFolders: (folders: string[]) => Promise<AiConfig>;
  removeCodeFolder: (folder: string) => Promise<AiConfig>;
  startIndex: (options?: { folders?: string[]; forceReindex?: boolean }) => Promise<void>;
  pauseIndex: () => Promise<void>;
  resumeIndex: () => Promise<void>;
  cancelIndex: () => Promise<void>;
  clearIndex: () => Promise<void>;
  runSearch: (
    request: Partial<AiSearchRequest> & { query?: string },
  ) => Promise<AiSearchResponse | null>;
  browseAssets: (request: AiBrowseRequest) => Promise<AiBrowseResponse | null>;
  getLibraryInsights: () => Promise<AiLibraryInsights | null>;
  getSimilarClusters: (request: AiClusterRequest) => Promise<AiClustersResponse | null>;
  getVisualMap: (request: AiVisualMapRequest) => Promise<AiVisualMapResponse | null>;
  retryFailed: () => Promise<number>;
  findSimilar: (
    path: string,
    options?: { colorHex?: string | null; limit?: number },
  ) => Promise<AiSearchResponse | null>;
  searchByImageFile: (
    file: File,
    options?: {
      colorHex?: string | null;
      colorTolerance?: number | null;
      modalities?: FileModality[];
      limit?: number;
    },
  ) => Promise<AiSearchResponse | null>;
  searchClipboardImage: (options?: {
    limit?: number;
    colorHex?: string | null;
  }) => Promise<AiSearchResponse | null>;
  openHit: (hit: Pick<AiSearchHit, 'path' | 'loc' | 'modality'>) => Promise<void>;
  setAnnotation: (
    path: string,
    payload: { tags: string[]; note: string | null; starred: boolean },
  ) => Promise<FileAnnotation | null>;
  batchAddTag: (paths: string[], tag: string) => Promise<number>;
  listTags: () => Promise<TagCount[]>;
};

export function useAiModule(options: UseAiModuleOptions = {}): UseAiModuleResult {
  const isTauri = options.isTauriOverride ?? isTauriRuntime();
  const [config, setConfig] = useState<AiConfig>(() => ({
    ...DEFAULT_AI_CONFIG,
    enabled: readPersistedEnabledFlag(),
  }));
  const [status, setStatus] = useState<AiModuleStatus | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<AiDownloadProgress | null>(null);
  const [indexProgress, setIndexProgress] = useState<AiIndexProgress | null>(null);
  const [searchResponse, setSearchResponse] = useState<AiSearchResponse | null>(null);
  const [browseResponse, setBrowseResponse] = useState<AiBrowseResponse | null>(null);
  const [insights, setInsights] = useState<AiLibraryInsights | null>(null);
  const [clustersResponse, setClustersResponse] = useState<AiClustersResponse | null>(null);
  const [visualMapResponse, setVisualMapResponse] = useState<AiVisualMapResponse | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [isBrowsing, setIsBrowsing] = useState(false);
  const [isLoadingInsights, setIsLoadingInsights] = useState(false);
  const [isLoadingClusters, setIsLoadingClusters] = useState(false);
  const [isLoadingMap, setIsLoadingMap] = useState(false);
  const [isRetryingFailed, setIsRetryingFailed] = useState(false);
  const [isLoadingConfig, setIsLoadingConfig] = useState(false);
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const configRef = useRef<AiConfig>(config);
  configRef.current = config;
  const hasLoadedInsightsRef = useRef(false);

  const clearError = useCallback(() => setError(null), []);

  const refreshConfig = useCallback(async (): Promise<AiConfig> => {
    if (!isTauri) {
      return configRef.current;
    }
    setIsLoadingConfig(true);
    try {
      const next = await invoke<AiConfig>('ai_get_config');
      writePersistedEnabledFlag(next.enabled);
      setConfig(next);
      configRef.current = next;
      return next;
    } catch (err) {
      setError(toErrorMessage(err, '读取 AI 配置失败'));
      return configRef.current;
    } finally {
      setIsLoadingConfig(false);
    }
  }, [isTauri]);

  const refreshStatus = useCallback(async (): Promise<AiModuleStatus | null> => {
    if (!isTauri) {
      return null;
    }
    setIsLoadingStatus(true);
    try {
      const next = await invoke<AiModuleStatus>('ai_get_status');
      setStatus(next);
      return next;
    } catch (err) {
      setError(toErrorMessage(err, '读取 AI 状态失败'));
      return null;
    } finally {
      setIsLoadingStatus(false);
    }
  }, [isTauri]);

  const updateConfig = useCallback(
    async (patch: Partial<AiConfig>): Promise<AiConfig> => {
      const merged: AiConfig = {
        ...configRef.current,
        ...patch,
      };
      if (!isTauri) {
        writePersistedEnabledFlag(merged.enabled);
        setConfig(merged);
        configRef.current = merged;
        if (!merged.enabled) {
          setDownloadProgress(null);
          setIndexProgress(null);
          setSearchResponse(null);
          setBrowseResponse(null);
          setInsights(null);
          setClustersResponse(null);
          setVisualMapResponse(null);
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  enabled: false,
                  runtime_mode: 'stopped',
                  is_downloading: false,
                  is_indexing: false,
                  is_paused: false,
                }
              : prev,
          );
        }
        return merged;
      }

      setError(null);
      try {
        const saved = await invoke<AiConfig>('ai_set_config', { config: merged });
        writePersistedEnabledFlag(saved.enabled);
        setConfig(saved);
        configRef.current = saved;
        if (!saved.enabled) {
          setDownloadProgress(null);
          setIndexProgress(null);
          setSearchResponse(null);
          setBrowseResponse(null);
          setInsights(null);
          setClustersResponse(null);
          setVisualMapResponse(null);
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  enabled: false,
                  runtime_mode: 'stopped',
                  is_downloading: false,
                  is_indexing: false,
                  is_paused: false,
                }
              : prev,
          );
        } else {
          void refreshStatus();
        }
        return saved;
      } catch (err) {
        setError(toErrorMessage(err, '保存 AI 配置失败'));
        throw err;
      }
    },
    [isTauri, refreshStatus],
  );

  const setEnabled = useCallback(
    async (enabled: boolean): Promise<AiConfig> => updateConfig({ enabled }),
    [updateConfig],
  );

  // Zero-overhead invariant:
  // When localStorage flag is false (default OFF), NEVER call listen(), NEVER poll status,
  // and NEVER invoke ai_get_status(). Only sync config & attach listeners when enabled === true.
  useEffect(() => {
    if (!isTauri || !config.enabled) {
      return;
    }

    let cancelled = false;
    const unlisteners: UnlistenFn[] = [];

    void refreshConfig();
    void refreshStatus();

    const setupListeners = async () => {
      try {
        const unlistenDownload = await listen<AiDownloadProgress>(
          AI_EVENTS.downloadProgress,
          (event) => {
            if (cancelled) return;
            const payload = event.payload;
            setDownloadProgress(payload);
            if (payload.error) {
              setError(payload.error);
            }
            if (payload.done || payload.error) {
              void refreshStatus();
            }
          },
        );
        if (cancelled) {
          unlistenDownload();
        } else {
          unlisteners.push(unlistenDownload);
        }

        const unlistenIndex = await listen<AiIndexProgress>(
          AI_EVENTS.indexProgress,
          (event) => {
            if (cancelled) return;
            const payload = event.payload;
            setIndexProgress(payload);
            if (payload.error) {
              setError(payload.error);
            }
            if (!payload.is_indexing) {
              void refreshStatus();
              if (hasLoadedInsightsRef.current) {
                void invoke<AiLibraryInsights>('ai_get_library_insights')
                  .then((nextInsights) => {
                    if (!cancelled) {
                      setInsights(nextInsights);
                    }
                  })
                  .catch(() => {
                    // Best-effort refresh after indexing completes.
                  });
              }
            }
          },
        );
        if (cancelled) {
          unlistenIndex();
        } else {
          unlisteners.push(unlistenIndex);
        }
      } catch (err) {
        if (!cancelled) {
          setError(toErrorMessage(err, '监听 AI 后台进度失败'));
        }
      }
    };

    void setupListeners();

    return () => {
      cancelled = true;
      for (const unlisten of unlisteners) {
        try {
          unlisten();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  }, [config.enabled, isTauri, refreshConfig, refreshStatus]);

  // Poll status ONLY while enabled AND actively downloading/indexing.
  const shouldPollStatus =
    isTauri &&
    config.enabled &&
    Boolean(status?.is_downloading || status?.is_indexing || indexProgress?.is_indexing);

  useEffect(() => {
    if (!shouldPollStatus) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, STATUS_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [refreshStatus, shouldPollStatus]);

  const downloadModels = useCallback(
    async (opts?: { mirror?: ModelMirror; includeMedia?: boolean }): Promise<void> => {
      if (!isTauri) {
        return;
      }
      setError(null);
      const mirror = opts?.mirror ?? configRef.current.mirror;
      const includeMedia = opts?.includeMedia ?? true;
      try {
        await invoke('ai_download_models', { mirror, includeMedia });
        await refreshStatus();
      } catch (err) {
        setError(toErrorMessage(err, '启动模型下载失败'));
      }
    },
    [isTauri, refreshStatus],
  );

  const cancelDownload = useCallback(async (): Promise<void> => {
    if (!isTauri) return;
    try {
      await invoke('ai_cancel_download');
      await refreshStatus();
    } catch (err) {
      setError(toErrorMessage(err, '取消下载失败'));
    }
  }, [isTauri, refreshStatus]);

  const deleteModels = useCallback(async (): Promise<void> => {
    if (!isTauri) return;
    setError(null);
    try {
      await invoke('ai_delete_models');
      setDownloadProgress(null);
      await refreshStatus();
    } catch (err) {
      setError(toErrorMessage(err, '删除模型失败'));
    }
  }, [isTauri, refreshStatus]);

  const importModels = useCallback(async (): Promise<AiImportModelsResult | null> => {
    if (!isTauri) return null;
    setError(null);
    try {
      const result = await invoke<AiImportModelsResult>('ai_import_models');
      if (!result.cancelled) {
        if (result.errors.length > 0 && result.imported_files.length === 0) {
          setError(result.errors.join('；'));
        }
        await refreshStatus();
      }
      return result;
    } catch (err) {
      setError(toErrorMessage(err, '导入本地模型失败'));
      return null;
    }
  }, [isTauri, refreshStatus]);

  const openModelsDir = useCallback(async (): Promise<string | null> => {
    if (!isTauri) return null;
    setError(null);
    try {
      return await invoke<string>('ai_open_models_dir');
    } catch (err) {
      setError(toErrorMessage(err, '打开模型目录失败'));
      return null;
    }
  }, [isTauri]);

  const pickFolders = useCallback(async (): Promise<string[]> => {
    if (!isTauri) return [];
    setError(null);
    try {
      const picked = await invoke<string[]>('ai_pick_folders');
      return Array.isArray(picked) ? picked.filter((p) => p.trim().length > 0) : [];
    } catch (err) {
      setError(toErrorMessage(err, '选择文件夹失败'));
      return [];
    }
  }, [isTauri]);

  const addIndexedFolders = useCallback(
    async (folders: string[]): Promise<AiConfig> => {
      const current = configRef.current.indexed_folders;
      const next = [...current];
      for (const folder of folders) {
        const trimmed = folder.trim();
        if (trimmed && !next.includes(trimmed)) {
          next.push(trimmed);
        }
      }
      if (next.length === current.length) {
        return configRef.current;
      }
      return updateConfig({ indexed_folders: next });
    },
    [updateConfig],
  );

  const removeIndexedFolder = useCallback(
    async (folder: string): Promise<AiConfig> => {
      const next = configRef.current.indexed_folders.filter((item) => item !== folder);
      return updateConfig({ indexed_folders: next });
    },
    [updateConfig],
  );

  const addCodeFolders = useCallback(
    async (folders: string[]): Promise<AiConfig> => {
      const current = configRef.current.code_folders;
      const next = [...current];
      for (const folder of folders) {
        const trimmed = folder.trim();
        if (trimmed && !next.includes(trimmed)) {
          next.push(trimmed);
        }
      }
      if (next.length === current.length) {
        return configRef.current;
      }
      return updateConfig({ code_folders: next });
    },
    [updateConfig],
  );

  const removeCodeFolder = useCallback(
    async (folder: string): Promise<AiConfig> => {
      const next = configRef.current.code_folders.filter((item) => item !== folder);
      return updateConfig({ code_folders: next });
    },
    [updateConfig],
  );

  const startIndex = useCallback(
    async (opts?: { folders?: string[]; forceReindex?: boolean }): Promise<void> => {
      if (!isTauri) return;
      setError(null);
      try {
        await invoke('ai_start_index', {
          folders: opts?.folders,
          forceReindex: opts?.forceReindex ?? false,
        });
        await refreshStatus();
      } catch (err) {
        setError(toErrorMessage(err, '启动 AI 索引失败'));
      }
    },
    [isTauri, refreshStatus],
  );

  const pauseIndex = useCallback(async (): Promise<void> => {
    if (!isTauri) return;
    try {
      await invoke('ai_pause_index');
      await refreshStatus();
    } catch (err) {
      setError(toErrorMessage(err, '暂停索引失败'));
    }
  }, [isTauri, refreshStatus]);

  const resumeIndex = useCallback(async (): Promise<void> => {
    if (!isTauri) return;
    try {
      await invoke('ai_resume_index');
      await refreshStatus();
    } catch (err) {
      setError(toErrorMessage(err, '恢复索引失败'));
    }
  }, [isTauri, refreshStatus]);

  const cancelIndex = useCallback(async (): Promise<void> => {
    if (!isTauri) return;
    try {
      await invoke('ai_cancel_index');
      await refreshStatus();
    } catch (err) {
      setError(toErrorMessage(err, '取消索引失败'));
    }
  }, [isTauri, refreshStatus]);

  const clearIndex = useCallback(async (): Promise<void> => {
    if (!isTauri) return;
    setError(null);
    try {
      await invoke('ai_clear_index');
      setIndexProgress(null);
      setSearchResponse(null);
      setBrowseResponse(null);
      setInsights(null);
      setClustersResponse(null);
      setVisualMapResponse(null);
      await refreshStatus();
    } catch (err) {
      setError(toErrorMessage(err, '清空 AI 索引失败'));
    }
  }, [isTauri, refreshStatus]);

  const browseAssets = useCallback(
    async (request: AiBrowseRequest): Promise<AiBrowseResponse | null> => {
      if (!isTauri || !configRef.current.enabled) return null;
      setIsBrowsing(true);
      setError(null);
      try {
        const res = await invoke<AiBrowseResponse>('ai_browse_assets', { request });
        setBrowseResponse(res);
        return res;
      } catch (err) {
        setError(toErrorMessage(err, '浏览 AI 素材库失败'));
        return null;
      } finally {
        setIsBrowsing(false);
      }
    },
    [isTauri],
  );

  const getLibraryInsights = useCallback(async (): Promise<AiLibraryInsights | null> => {
    if (!isTauri || !configRef.current.enabled) return null;
    hasLoadedInsightsRef.current = true;
    setIsLoadingInsights(true);
    try {
      const res = await invoke<AiLibraryInsights>('ai_get_library_insights');
      setInsights(res);
      return res;
    } catch (err) {
      setError(toErrorMessage(err, '读取 AI 图库统计失败'));
      return null;
    } finally {
      setIsLoadingInsights(false);
    }
  }, [isTauri]);

  const getSimilarClusters = useCallback(
    async (request: AiClusterRequest): Promise<AiClustersResponse | null> => {
      if (!isTauri || !configRef.current.enabled) return null;
      setIsLoadingClusters(true);
      setError(null);
      try {
        const res = await invoke<AiClustersResponse>('ai_get_similar_clusters', { request });
        setClustersResponse(res);
        return res;
      } catch (err) {
        setError(toErrorMessage(err, '计算相似款聚类失败'));
        return null;
      } finally {
        setIsLoadingClusters(false);
      }
    },
    [isTauri],
  );

  const getVisualMap = useCallback(
    async (request: AiVisualMapRequest): Promise<AiVisualMapResponse | null> => {
      if (!isTauri || !configRef.current.enabled) return null;
      setIsLoadingMap(true);
      setError(null);
      try {
        const res = await invoke<AiVisualMapResponse>('ai_get_visual_map', { request });
        setVisualMapResponse(res);
        return res;
      } catch (err) {
        setError(toErrorMessage(err, '计算语义星图失败'));
        return null;
      } finally {
        setIsLoadingMap(false);
      }
    },
    [isTauri],
  );

  const retryFailed = useCallback(async (): Promise<number> => {
    if (!isTauri || !configRef.current.enabled) return 0;
    setIsRetryingFailed(true);
    setError(null);
    try {
      const resetCount = await invoke<number>('ai_retry_failed');
      await refreshStatus();
      await getLibraryInsights();
      return typeof resetCount === 'number' ? resetCount : 0;
    } catch (err) {
      setError(toErrorMessage(err, '重试失败文件出错'));
      return 0;
    } finally {
      setIsRetryingFailed(false);
    }
  }, [getLibraryInsights, isTauri, refreshStatus]);

  const runSearch = useCallback(
    async (
      req: Partial<AiSearchRequest> & { query?: string },
    ): Promise<AiSearchResponse | null> => {
      if (!isTauri) return null;
      const fullRequest = createEmptyAiSearchRequest({
        ...req,
        mrl_dim: req.mrl_dim ?? configRef.current.mrl_dim,
      });
      setIsSearching(true);
      setError(null);
      try {
        const res = await invoke<AiSearchResponse>('ai_search', { request: fullRequest });
        setSearchResponse(res);
        return res;
      } catch (err) {
        setError(toErrorMessage(err, 'AI 语义搜索失败'));
        return null;
      } finally {
        setIsSearching(false);
      }
    },
    [isTauri],
  );

  const findSimilar = useCallback(
    async (
      path: string,
      opts?: { colorHex?: string | null; limit?: number },
    ): Promise<AiSearchResponse | null> => {
      if (!isTauri) return null;
      setIsSearching(true);
      setError(null);
      try {
        const res = await invoke<AiSearchResponse>('ai_find_similar', {
          path,
          colorHex: opts?.colorHex ?? null,
          limit: opts?.limit,
        });
        setSearchResponse(res);
        return res;
      } catch (err) {
        setError(toErrorMessage(err, '查找相似款失败'));
        return null;
      } finally {
        setIsSearching(false);
      }
    },
    [isTauri],
  );

  const searchByImageFile = useCallback(
    async (
      file: File,
      opts?: {
        colorHex?: string | null;
        colorTolerance?: number | null;
        modalities?: FileModality[];
        limit?: number;
      },
    ): Promise<AiSearchResponse | null> => {
      if (!isTauri) return null;
      setIsSearching(true);
      setError(null);
      try {
        const base64 = await fileToBase64(file);
        const req = createEmptyAiSearchRequest({
          query: '',
          query_image_base64: base64,
          color_hex: opts?.colorHex ?? null,
          color_tolerance: opts?.colorTolerance ?? null,
          modalities: opts?.modalities ?? ['image'],
          mrl_dim: configRef.current.mrl_dim,
          limit: opts?.limit ?? 60,
        });
        const res = await invoke<AiSearchResponse>('ai_search', { request: req });
        setSearchResponse(res);
        return res;
      } catch (err) {
        setError(toErrorMessage(err, '以图搜图失败'));
        return null;
      } finally {
        setIsSearching(false);
      }
    },
    [isTauri],
  );

  const searchClipboardImage = useCallback(
    async (opts?: {
      limit?: number;
      colorHex?: string | null;
    }): Promise<AiSearchResponse | null> => {
      if (!isTauri) return null;
      setIsSearching(true);
      setError(null);
      try {
        const res = await invoke<AiSearchResponse>('ai_search_clipboard_image', {
          limit: opts?.limit,
          colorHex: opts?.colorHex ?? null,
        });
        setSearchResponse(res);
        return res;
      } catch (err) {
        setError(toErrorMessage(err, '读取剪贴板图片搜索失败'));
        return null;
      } finally {
        setIsSearching(false);
      }
    },
    [isTauri],
  );

  const openHit = useCallback(
    async (hit: Pick<AiSearchHit, 'path' | 'loc' | 'modality'>): Promise<void> => {
      if (!isTauri) return;
      try {
        await invoke('ai_open_hit', {
          path: hit.path,
          loc: hit.loc ?? null,
          modality: hit.modality,
        });
      } catch (err) {
        setError(toErrorMessage(err, '打开文件失败'));
      }
    },
    [isTauri],
  );

  const setAnnotation = useCallback(
    async (
      path: string,
      payload: { tags: string[]; note: string | null; starred: boolean },
    ): Promise<FileAnnotation | null> => {
      if (!isTauri || !configRef.current.enabled) return null;
      setError(null);
      try {
        const saved = await invoke<FileAnnotation>('ai_set_annotation', {
          path,
          tags: payload.tags,
          note: payload.note,
          starred: payload.starred,
        });
        const patchHit = (h: AiSearchHit): AiSearchHit =>
          h.path === saved.path
            ? { ...h, tags: saved.tags, note: saved.note, starred: saved.starred }
            : h;
        setSearchResponse((prev) => (prev ? { ...prev, hits: prev.hits.map(patchHit) } : prev));
        setBrowseResponse((prev) => (prev ? { ...prev, hits: prev.hits.map(patchHit) } : prev));
        setClustersResponse((prev) =>
          prev
            ? {
                ...prev,
                clusters: prev.clusters.map((c) => ({
                  ...c,
                  members: c.members.map(patchHit),
                })),
              }
            : prev,
        );
        setVisualMapResponse((prev) =>
          prev
            ? {
                ...prev,
                points: prev.points.map((p) =>
                  p.path === saved.path
                    ? { ...p, tags: saved.tags, note: saved.note, starred: saved.starred }
                    : p,
                ),
              }
            : prev,
        );
        void getLibraryInsights();
        return saved;
      } catch (err) {
        setError(toErrorMessage(err, '保存标签与备注失败'));
        return null;
      }
    },
    [getLibraryInsights, isTauri],
  );

  const batchAddTag = useCallback(
    async (paths: string[], tag: string): Promise<number> => {
      if (!isTauri || !configRef.current.enabled) return 0;
      const clean = tag.trim().replace(/^#+/, '').trim();
      if (!clean || paths.length === 0) return 0;
      setError(null);
      try {
        const count = await invoke<number>('ai_batch_add_tag', { paths, tag: clean });
        const pathSet = new Set(paths);
        const appendTag = (h: AiSearchHit): AiSearchHit => {
          if (!pathSet.has(h.path)) return h;
          const prevTags = h.tags ?? [];
          if (prevTags.some((t) => t.toLowerCase() === clean.toLowerCase())) return h;
          return { ...h, tags: [...prevTags, clean] };
        };
        setSearchResponse((prev) => (prev ? { ...prev, hits: prev.hits.map(appendTag) } : prev));
        setBrowseResponse((prev) => (prev ? { ...prev, hits: prev.hits.map(appendTag) } : prev));
        setClustersResponse((prev) =>
          prev
            ? {
                ...prev,
                clusters: prev.clusters.map((c) => ({
                  ...c,
                  members: c.members.map(appendTag),
                })),
              }
            : prev,
        );
        setVisualMapResponse((prev) =>
          prev
            ? {
                ...prev,
                points: prev.points.map((p) => {
                  if (!pathSet.has(p.path)) return p;
                  const prevTags = p.tags ?? [];
                  if (prevTags.some((t) => t.toLowerCase() === clean.toLowerCase())) return p;
                  return { ...p, tags: [...prevTags, clean] };
                }),
              }
            : prev,
        );
        void getLibraryInsights();
        return typeof count === 'number' ? count : 0;
      } catch (err) {
        setError(toErrorMessage(err, '批量打标签失败'));
        return 0;
      }
    },
    [getLibraryInsights, isTauri],
  );

  const listTags = useCallback(async (): Promise<TagCount[]> => {
    if (!isTauri || !configRef.current.enabled) return [];
    try {
      const res = await invoke<TagCount[]>('ai_list_tags');
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }, [isTauri]);

  return {
    config,
    status,
    downloadProgress,
    indexProgress,
    searchResponse,
    browseResponse,
    insights,
    clustersResponse,
    visualMapResponse,
    isSearching,
    isBrowsing,
    isLoadingInsights,
    isLoadingClusters,
    isLoadingMap,
    isRetryingFailed,
    isLoadingConfig,
    isLoadingStatus,
    error,
    isTauri,
    clearError,
    refreshConfig,
    updateConfig,
    setEnabled,
    refreshStatus,
    downloadModels,
    cancelDownload,
    deleteModels,
    importModels,
    openModelsDir,
    pickFolders,
    addIndexedFolders,
    removeIndexedFolder,
    addCodeFolders,
    removeCodeFolder,
    startIndex,
    pauseIndex,
    resumeIndex,
    cancelIndex,
    clearIndex,
    runSearch,
    browseAssets,
    getLibraryInsights,
    getSimilarClusters,
    getVisualMap,
    retryFailed,
    findSimilar,
    searchByImageFile,
    searchClipboardImage,
    openHit,
    setAnnotation,
    batchAddTag,
    listTags,
  };
}
