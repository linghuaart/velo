import React, { useEffect, useState } from 'react';
import {
  AI_BREW_INSTALL_COMMAND,
  AI_IDLE_UNLOAD_OPTIONS,
  AI_MODEL_FILENAMES,
  AI_MODEL_SIZES,
  AI_MODELS_DIR_DISPLAY,
  AI_MRL_DIMENSIONS,
  buildAiCurlDownloadCommand,
  buildAiModelDownloadUrl,
  type AiConfig,
  type AiDownloadProgress,
  type AiFolderIndexSummary,
  type AiImportModelsResult,
  type AiIndexProgress,
  type AiModuleStatus,
  type ModelMirror,
  type MrlDimension,
} from '../types/ai';
import './AiModule.css';

async function openExternalUrl(url: string): Promise<void> {
  try {
    const opener = await import('@tauri-apps/plugin-opener');
    if (typeof opener.openUrl === 'function') {
      await opener.openUrl(url);
      return;
    }
  } catch {
    // Fallback to browser window.open in non-Tauri environments.
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export type AiSettingsSectionProps = {
  config: AiConfig;
  status: AiModuleStatus | null;
  downloadProgress: AiDownloadProgress | null;
  indexProgress: AiIndexProgress | null;
  error?: string | null;
  onClearError?: () => void;
  onToggleEnabled: (enabled: boolean) => Promise<void> | void;
  onUpdateConfig: (patch: Partial<AiConfig>) => Promise<void> | void;
  onRefreshStatus?: () => Promise<void> | void;
  onDownloadModels: (options: {
    mirror: ModelMirror;
    includeMedia: boolean;
  }) => Promise<void> | void;
  onCancelDownload: () => Promise<void> | void;
  onDeleteModels: () => Promise<void> | void;
  onImportModels?: () => Promise<AiImportModelsResult | null> | void;
  onOpenModelsDir?: () => Promise<string | null> | void;
  onPickFolders: () => Promise<string[]>;
  onStartIndex: (options?: {
    folders?: string[];
    forceReindex?: boolean;
  }) => Promise<void> | void;
  onPauseIndex: () => Promise<void> | void;
  onResumeIndex: () => Promise<void> | void;
  onCancelIndex: () => Promise<void> | void;
  onClearIndex: () => Promise<void> | void;
  className?: string;
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '计算中…';
  return `${formatBytes(bps)}/s`;
}

function runtimeModeLabel(mode: AiModuleStatus['runtime_mode'] | undefined): string {
  switch (mode) {
    case 'query_text':
      return '文本查询模式 (~250 MB)';
    case 'multimodal':
      return '多模态推理中 (~1 GB)';
    default:
      return '已休眠 (0 MB)';
  }
}

export function AiSettingsSection({
  config,
  status,
  downloadProgress,
  indexProgress,
  error = null,
  onClearError,
  onToggleEnabled,
  onUpdateConfig,
  onRefreshStatus,
  onDownloadModels,
  onCancelDownload,
  onDeleteModels,
  onImportModels,
  onOpenModelsDir,
  onPickFolders,
  onStartIndex,
  onPauseIndex,
  onResumeIndex,
  onCancelIndex,
  onClearIndex,
  className = '',
}: AiSettingsSectionProps): React.JSX.Element {
  const [includeMedia, setIncludeMedia] = useState<boolean>(true);
  const [customLlamaInput, setCustomLlamaInput] = useState<string>(
    config.custom_llama_path ?? '',
  );
  const [copiedBrew, setCopiedBrew] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isImportingModels, setIsImportingModels] = useState<boolean>(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [confirmDeleteModels, setConfirmDeleteModels] = useState<boolean>(false);
  const [confirmClearIndex, setConfirmClearIndex] = useState<boolean>(false);

  useEffect(() => {
    setCustomLlamaInput(config.custom_llama_path ?? '');
  }, [config.custom_llama_path]);

  const isDownloading = Boolean(
    status?.is_downloading || (downloadProgress && !downloadProgress.done && !downloadProgress.error),
  );
  const isIndexing = Boolean(status?.is_indexing || indexProgress?.is_indexing);
  const isPaused = Boolean(status?.is_paused || indexProgress?.is_paused);

  const textReady = Boolean(status?.text_model_ready);
  const mediaReady = Boolean(status?.media_model_ready);
  const hasAnyModel = textReady || mediaReady;

  const downloadPercent = (() => {
    if (!downloadProgress) return 0;
    const total = downloadProgress.overall_total || downloadProgress.total_bytes || 0;
    const done = downloadProgress.overall_downloaded || downloadProgress.downloaded_bytes || 0;
    if (total <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
  })();

  const indexTotal = indexProgress?.total ?? status?.stats.total_files ?? 0;
  const indexProcessed = indexProgress?.processed ?? status?.stats.indexed_files ?? 0;
  const indexPercent =
    indexTotal > 0 ? Math.max(0, Math.min(100, Math.round((indexProcessed / indexTotal) * 100))) : 0;

  const folderStatsMap = new Map<string, AiFolderIndexSummary>();
  if (status?.folders) {
    for (const summary of status.folders) {
      folderStatsMap.set(summary.path, summary);
    }
  }

  const handleCopyBrew = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(AI_BREW_INSTALL_COMMAND);
      setCopiedBrew(true);
      window.setTimeout(() => setCopiedBrew(false), 1800);
    } catch {
      setCopiedBrew(false);
    }
  };

  const handleCopyText = async (key: string, text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      setCopiedKey(null);
    }
  };

  const handleImportModelsClick = async (): Promise<void> => {
    if (!onImportModels || isImportingModels) return;
    setIsImportingModels(true);
    setImportNotice(null);
    try {
      const result = await onImportModels();
      if (result && !result.cancelled) {
        if (result.imported_files.length > 0) {
          const summary = `已校验并导入 ${result.imported_files.join('、')}`;
          setImportNotice(
            result.errors.length > 0
              ? `${summary}（另有 ${result.errors.length} 个文件未导入：${result.errors.join('；')}）`
              : `${summary}，可直接开始建立索引。`,
          );
        }
      }
    } finally {
      setIsImportingModels(false);
    }
  };

  const textModelUrl = buildAiModelDownloadUrl(config.mirror, AI_MODEL_FILENAMES.text);
  const mediaModelUrl = buildAiModelDownloadUrl(config.mirror, AI_MODEL_FILENAMES.media);
  const curlDownloadCmd = buildAiCurlDownloadCommand(config.mirror, includeMedia);

  const handleCommitCustomLlamaPath = (): void => {
    const trimmed = customLlamaInput.trim();
    const nextValue = trimmed.length > 0 ? trimmed : null;
    if (nextValue !== config.custom_llama_path) {
      void onUpdateConfig({ custom_llama_path: nextValue });
    }
  };

  const handleAddIndexedFolders = async (): Promise<void> => {
    const picked = await onPickFolders();
    if (!picked || picked.length === 0) return;
    const merged = [...config.indexed_folders];
    let changed = false;
    for (const folder of picked) {
      const trimmed = folder.trim();
      if (trimmed && !merged.includes(trimmed)) {
        merged.push(trimmed);
        changed = true;
      }
    }
    if (changed) {
      await onUpdateConfig({ indexed_folders: merged });
    }
  };

  const handleRemoveIndexedFolder = (folder: string): void => {
    void onUpdateConfig({
      indexed_folders: config.indexed_folders.filter((item) => item !== folder),
    });
  };

  const handleAddCodeFolders = async (): Promise<void> => {
    const picked = await onPickFolders();
    if (!picked || picked.length === 0) return;
    const merged = [...config.code_folders];
    let changed = false;
    for (const folder of picked) {
      const trimmed = folder.trim();
      if (trimmed && !merged.includes(trimmed)) {
        merged.push(trimmed);
        changed = true;
      }
    }
    if (changed) {
      await onUpdateConfig({ code_folders: merged });
    }
  };

  const handleRemoveCodeFolder = (folder: string): void => {
    void onUpdateConfig({
      code_folders: config.code_folders.filter((item) => item !== folder),
    });
  };

  const handleDeleteModelsClick = async (): Promise<void> => {
    if (!confirmDeleteModels) {
      setConfirmDeleteModels(true);
      return;
    }
    setConfirmDeleteModels(false);
    await onDeleteModels();
  };

  const handleClearIndexClick = async (): Promise<void> => {
    if (!confirmClearIndex) {
      setConfirmClearIndex(true);
      return;
    }
    setConfirmClearIndex(false);
    await onClearIndex();
  };

  return (
    <div className={`velo-ai-settings ${className}`.trim()} data-testid="ai-settings-section">
      {/* Master Opt-in Switch */}
      <div className="velo-prefs-group">
        <div className="velo-prefs-row">
          <div className="velo-prefs-row__copy">
            <div className="velo-ai-settings__header-row">
              <p className="velo-prefs-row__title">
                启用 AI 多模态语义扩展（EmbeddingGemma 2）
              </p>
              <span className="velo-ai-badge velo-ai-badge--muted">
                默认关闭 · 零内存开销 · 不影响 9ms 极速搜索
              </span>
            </div>
            <p className="velo-prefs-row__desc">
              仅在你手动开启后按需加载本地模型与向量索引；支持图片语义、以图搜图、主色筛选、OCR 文字与音视频片段检索。
            </p>
          </div>
          <div className="velo-prefs-row__control">
            <label className="preferences-switch velo-prefs-switch">
              <input
                type="checkbox"
                className="preferences-switch__input"
                aria-label="启用 AI 多模态语义扩展（EmbeddingGemma 2）"
                checked={config.enabled}
                onChange={(e) => void onToggleEnabled(e.target.checked)}
              />
              <span className="preferences-switch__track" aria-hidden="true" />
            </label>
          </div>
        </div>
      </div>

      {error ? (
        <div className="velo-ai-alert" role="alert">
          <span className="velo-ai-alert__text">{error}</span>
          {onClearError ? (
            <button
              type="button"
              className="velo-btn velo-btn--ghost velo-btn--xs"
              onClick={onClearError}
            >
              关闭
            </button>
          ) : null}
        </div>
      ) : null}

      {!config.enabled ? (
        <div className="velo-ai-disabled-note" data-testid="ai-disabled-banner">
          <span className="velo-ai-disabled-note__icon" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <path d="M8 2.2l1.4 3.4 3.4 1.4-3.4 1.4L8 11.8 6.6 8.4 3.2 7l3.4-1.4L8 2.2z" />
            </svg>
          </span>
          <span>
            当前处于完全休眠状态：不会打开 SQLite 向量库、不会启动 llama-server、不会注册后台监听。打开上方开关即可按需下载模型并配置索引目录。
          </span>
        </div>
      ) : (
        <>
          {/* 1. llama-server Runtime */}
          <div className="velo-prefs-group">
            <div className="velo-prefs-row velo-prefs-row--stacked">
              <div className="velo-prefs-row__top">
                <div className="velo-prefs-row__copy">
                  <div className="velo-ai-settings__header-row">
                    <p className="velo-prefs-row__title">llama-server 推理引擎</p>
                    {status?.llama_server_found ? (
                      <span className="velo-ai-badge velo-ai-badge--ready">
                        <span className="velo-ai-badge__dot" aria-hidden="true" />
                        已就绪{status.llama_server_version ? ` · ${status.llama_server_version}` : ''}
                      </span>
                    ) : (
                      <span className="velo-ai-badge velo-ai-badge--warn">
                        <span className="velo-ai-badge__dot" aria-hidden="true" />
                        未检测到 llama-server
                      </span>
                    )}
                    <span className="velo-ai-badge velo-ai-badge--accent">
                      {runtimeModeLabel(status?.runtime_mode)}
                    </span>
                  </div>
                  <p className="velo-prefs-row__desc">
                    {status?.llama_server_path
                      ? `路径：${status.llama_server_path}`
                      : '本地运行 Google EmbeddingGemma 2 (Q8_0)，仅监听 127.0.0.1 随机端口，空闲自动释放内存。'}
                  </p>
                </div>
                {onRefreshStatus ? (
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    onClick={() => void onRefreshStatus()}
                  >
                    重新检测
                  </button>
                ) : null}
              </div>

              {!status?.llama_server_found ? (
                <div className="velo-ai-code-box">
                  <code>{AI_BREW_INSTALL_COMMAND}</code>
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    onClick={() => void handleCopyBrew()}
                  >
                    {copiedBrew ? '已复制' : '复制命令'}
                  </button>
                </div>
              ) : null}

              <div className="velo-prefs-row__top" style={{ alignItems: 'center' }}>
                <input
                  type="text"
                  className="velo-ai-input"
                  aria-label="自定义 llama-server 路径"
                  placeholder="可选：自定义 llama-server 可执行文件路径（留空自动探测）"
                  value={customLlamaInput}
                  onChange={(e) => setCustomLlamaInput(e.target.value)}
                  onBlur={handleCommitCustomLlamaPath}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      handleCommitCustomLlamaPath();
                    }
                  }}
                />
                <button
                  type="button"
                  className="velo-btn velo-btn--secondary velo-btn--xs"
                  onClick={handleCommitCustomLlamaPath}
                >
                  应用
                </button>
              </div>
            </div>
          </div>

          {/* 2. Model Manager */}
          <div className="velo-prefs-group">
            <div className="velo-prefs-row">
              <div className="velo-prefs-row__copy">
                <p className="velo-prefs-row__title">模型下载源</p>
                <p className="velo-prefs-row__desc">
                  固定校验 Q8_0 量化权重与 SHA-256，支持断点续传。国内网络推荐 hf-mirror 镜像。
                </p>
              </div>
              <div className="velo-prefs-row__control">
                <div className="velo-segmented velo-segmented--wide" role="group" aria-label="模型下载源">
                  <button
                    type="button"
                    className={`velo-segmented__btn${config.mirror === 'huggingface' ? ' is-active' : ''}`}
                    aria-pressed={config.mirror === 'huggingface'}
                    onClick={() => void onUpdateConfig({ mirror: 'huggingface' })}
                  >
                    HuggingFace
                  </button>
                  <button
                    type="button"
                    className={`velo-segmented__btn${config.mirror === 'hf_mirror' ? ' is-active' : ''}`}
                    aria-pressed={config.mirror === 'hf_mirror'}
                    onClick={() => void onUpdateConfig({ mirror: 'hf_mirror' })}
                  >
                    国内镜像 (hf-mirror)
                  </button>
                </div>
              </div>
            </div>

            <div className="velo-prefs-row velo-prefs-row--stacked">
              <div className="velo-ai-model-grid">
                <div className="velo-ai-model-card">
                  <div className="velo-ai-model-card__top">
                    <span className="velo-ai-model-card__name">文本编码模型</span>
                    <span
                      className={`velo-ai-badge ${
                        textReady ? 'velo-ai-badge--ready' : 'velo-ai-badge--muted'
                      }`}
                    >
                      {textReady ? '已就绪' : '未下载'}
                    </span>
                  </div>
                  <span className="velo-ai-model-card__meta">
                    {AI_MODEL_FILENAMES.text} · {AI_MODEL_SIZES.textLabel}
                  </span>
                  <div className="velo-ai-model-card__links">
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() => void openExternalUrl(textModelUrl)}
                    >
                      浏览器下载
                    </button>
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() => void handleCopyText('text-url', textModelUrl)}
                    >
                      {copiedKey === 'text-url' ? '已复制链接' : '复制直链'}
                    </button>
                  </div>
                </div>

                <div className="velo-ai-model-card">
                  <div className="velo-ai-model-card__top">
                    <span className="velo-ai-model-card__name">视觉/音频多模态模型</span>
                    <span
                      className={`velo-ai-badge ${
                        mediaReady ? 'velo-ai-badge--ready' : 'velo-ai-badge--muted'
                      }`}
                    >
                      {mediaReady ? '已就绪' : '未下载'}
                    </span>
                  </div>
                  <span className="velo-ai-model-card__meta">
                    {AI_MODEL_FILENAMES.media} · {AI_MODEL_SIZES.mediaLabel}
                  </span>
                  <div className="velo-ai-model-card__links">
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() => void openExternalUrl(mediaModelUrl)}
                    >
                      浏览器下载
                    </button>
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() => void handleCopyText('media-url', mediaModelUrl)}
                    >
                      {copiedKey === 'media-url' ? '已复制链接' : '复制直链'}
                    </button>
                  </div>
                </div>
              </div>

              {importNotice ? (
                <div className="velo-ai-success-note" role="status">
                  <span>{importNotice}</span>
                  <button
                    type="button"
                    className="velo-btn velo-btn--ghost velo-btn--xs"
                    onClick={() => setImportNotice(null)}
                  >
                    关闭
                  </button>
                </div>
              ) : null}

              {downloadProgress && !downloadProgress.done ? (
                <div className="velo-ai-progress-wrap" data-testid="ai-download-progress">
                  <div className="velo-ai-progress-meta">
                    <span className="velo-ai-progress-meta__file">
                      {downloadProgress.stage || '下载中'} · {downloadProgress.file_name}
                    </span>
                    <span className="velo-tabular">
                      {formatBytes(
                        downloadProgress.overall_downloaded || downloadProgress.downloaded_bytes,
                      )}{' '}
                      / {formatBytes(downloadProgress.overall_total || downloadProgress.total_bytes)} ·{' '}
                      {formatSpeed(downloadProgress.speed_bps)} ({downloadPercent}%)
                    </span>
                  </div>
                  <div className="velo-ai-progress-track">
                    <div
                      className="velo-ai-progress-fill"
                      style={{ width: `${downloadPercent}%` }}
                    />
                  </div>
                </div>
              ) : null}

              <div className="velo-ai-actions-row">
                {!isDownloading ? (
                  <>
                    <button
                      type="button"
                      className="velo-btn velo-btn--primary velo-btn--xs"
                      onClick={() =>
                        void onDownloadModels({ mirror: config.mirror, includeMedia })
                      }
                    >
                      {textReady && (!includeMedia || mediaReady) ? '校验 / 重新下载' : '一键下载模型'}
                    </button>
                    {onImportModels ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--secondary velo-btn--xs"
                        disabled={isImportingModels}
                        onClick={() => void handleImportModelsClick()}
                      >
                        {isImportingModels ? '校验并导入中…' : '导入本地模型 (.gguf)'}
                      </button>
                    ) : null}
                    {onOpenModelsDir ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--secondary velo-btn--xs"
                        onClick={() => void onOpenModelsDir()}
                      >
                        打开模型目录
                      </button>
                    ) : null}
                    <label className="velo-ai-check-label">
                      <input
                        type="checkbox"
                        checked={includeMedia}
                        onChange={(e) => setIncludeMedia(e.target.checked)}
                      />
                      包含视觉与音频多模态 ({AI_MODEL_SIZES.mediaLabel})
                    </label>
                  </>
                ) : (
                  <button
                    type="button"
                    className="velo-btn velo-btn--secondary velo-btn--xs"
                    onClick={() => void onCancelDownload()}
                  >
                    取消下载
                  </button>
                )}

                {hasAnyModel && !isDownloading ? (
                  <div style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
                    {confirmDeleteModels ? (
                      <>
                        <button
                          type="button"
                          className="velo-btn velo-btn--danger velo-btn--xs"
                          onClick={() => void handleDeleteModelsClick()}
                        >
                          确认删除模型
                        </button>
                        <button
                          type="button"
                          className="velo-btn velo-btn--ghost velo-btn--xs"
                          onClick={() => setConfirmDeleteModels(false)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="velo-btn velo-btn--danger-ghost velo-btn--xs"
                        onClick={() => void handleDeleteModelsClick()}
                      >
                        删除本地模型
                      </button>
                    )}
                  </div>
                ) : null}
              </div>

              <details className="velo-ai-manual-box">
                <summary className="velo-ai-manual-box__summary">
                  网络较慢或想用下载器？查看手动下载 &amp; 终端断点续传命令
                </summary>
                <div className="velo-ai-manual-box__body">
                  <p className="velo-prefs-row__desc">
                    用浏览器、Motrix、迅雷或终端下载完两个 <code>.gguf</code> 文件后，点击上方
                    <strong>「导入本地模型 (.gguf)」</strong>（会自动按 SHA-256 校验识别，哪怕改名也能导入），或直接放入{' '}
                    <code>{AI_MODELS_DIR_DISPLAY}</code> 后点重新检测。
                  </p>
                  <div className="velo-ai-code-box velo-ai-code-box--multiline">
                    <code>{curlDownloadCmd}</code>
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      onClick={() => void handleCopyText('curl-cmd', curlDownloadCmd)}
                    >
                      {copiedKey === 'curl-cmd' ? '已复制命令' : '复制终端命令'}
                    </button>
                  </div>
                </div>
              </details>
            </div>
          </div>

          {/* 3. Indexed Folders & Controls */}
          <div className="velo-prefs-group">
            <div className="velo-prefs-row velo-prefs-row--stacked">
              <div className="velo-prefs-row__top">
                <div className="velo-prefs-row__copy">
                  <p className="velo-prefs-row__title">AI 语义索引目录</p>
                  <p className="velo-prefs-row__desc">
                    仅索引你主动添加的目录（自动跳过 .git / node_modules / 密钥 / .icloud 占位文件）。
                    {status
                      ? ` 当前共 ${status.stats.indexed_files} 个文件 · ${status.stats.vector_count} 条向量 · ${formatBytes(status.stats.db_size_bytes)}`
                      : ''}
                  </p>
                </div>
                <button
                  type="button"
                  className="velo-btn velo-btn--secondary velo-btn--xs"
                  onClick={() => void handleAddIndexedFolders()}
                >
                  添加目录
                </button>
              </div>

              {config.indexed_folders.length === 0 ? (
                <div className="velo-ai-empty-inline">
                  尚未添加任何 AI 索引目录。点击右上角「添加目录」开始，例如饰品图库、合同文档或下载文件夹。
                </div>
              ) : (
                <div className="velo-ai-folder-list">
                  {config.indexed_folders.map((folder) => {
                    const summary = folderStatsMap.get(folder);
                    return (
                      <div key={folder} className="velo-ai-folder-item">
                        <div className="velo-ai-folder-item__info">
                          <span className="velo-ai-folder-item__path" title={folder}>
                            {folder}
                          </span>
                          <span className="velo-ai-folder-item__stats velo-tabular">
                            {summary
                              ? `已索引 ${summary.indexed_files} / ${summary.total_files}${
                                  summary.failed_files > 0
                                    ? ` · 失败 ${summary.failed_files}`
                                    : ''
                                }`
                              : '等待索引'}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="velo-btn velo-btn--ghost velo-btn--xs"
                          aria-label={`移除目录 ${folder}`}
                          onClick={() => handleRemoveIndexedFolder(folder)}
                        >
                          移除
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {isIndexing ? (
                <div className="velo-ai-progress-wrap" data-testid="ai-index-progress">
                  <div className="velo-ai-progress-meta">
                    <span className="velo-ai-progress-meta__file">
                      {isPaused ? '已暂停' : '索引中'} ·{' '}
                      {indexProgress?.current_file || status?.current_file || '准备文件中…'}
                    </span>
                    <span className="velo-tabular">
                      {indexProcessed} / {indexTotal} ({indexPercent}%)
                    </span>
                  </div>
                  <div className="velo-ai-progress-track">
                    <div className="velo-ai-progress-fill" style={{ width: `${indexPercent}%` }} />
                  </div>
                </div>
              ) : null}

              <div className="velo-ai-actions-row">
                {!isIndexing ? (
                  <>
                    <button
                      type="button"
                      className="velo-btn velo-btn--primary velo-btn--xs"
                      disabled={config.indexed_folders.length === 0 || !textReady}
                      onClick={() => void onStartIndex({ forceReindex: false })}
                    >
                      开始增量索引
                    </button>
                    <button
                      type="button"
                      className="velo-btn velo-btn--secondary velo-btn--xs"
                      disabled={config.indexed_folders.length === 0 || !textReady}
                      onClick={() => void onStartIndex({ forceReindex: true })}
                    >
                      全量重建
                    </button>
                  </>
                ) : (
                  <>
                    {isPaused ? (
                      <button
                        type="button"
                        className="velo-btn velo-btn--primary velo-btn--xs"
                        onClick={() => void onResumeIndex()}
                      >
                        继续
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="velo-btn velo-btn--secondary velo-btn--xs"
                        onClick={() => void onPauseIndex()}
                      >
                        暂停
                      </button>
                    )}
                    <button
                      type="button"
                      className="velo-btn velo-btn--ghost velo-btn--xs"
                      onClick={() => void onCancelIndex()}
                    >
                      停止
                    </button>
                  </>
                )}

                <div style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
                  {confirmClearIndex ? (
                    <>
                      <button
                        type="button"
                        className="velo-btn velo-btn--danger velo-btn--xs"
                        onClick={() => void handleClearIndexClick()}
                      >
                        确认清空索引
                      </button>
                      <button
                        type="button"
                        className="velo-btn velo-btn--ghost velo-btn--xs"
                        onClick={() => setConfirmClearIndex(false)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="velo-btn velo-btn--danger-ghost velo-btn--xs"
                      disabled={isIndexing}
                      onClick={() => void handleClearIndexClick()}
                    >
                      清空向量索引
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 4. Options: Code Folders, OCR, Media, MRL, Idle Timeout */}
          <div className="velo-prefs-group">
            <div className="velo-prefs-row velo-prefs-row--stacked">
              <div className="velo-prefs-row__top">
                <div className="velo-prefs-row__copy">
                  <p className="velo-prefs-row__title">代码语义检索目录</p>
                  <p className="velo-prefs-row__desc">
                    为指定代码仓库启用 code retrieval 专属前缀，按函数意图检索源码。
                  </p>
                </div>
                <button
                  type="button"
                  className="velo-btn velo-btn--secondary velo-btn--xs"
                  onClick={() => void handleAddCodeFolders()}
                >
                  添加代码目录
                </button>
              </div>
              {config.code_folders.length > 0 ? (
                <div className="velo-ai-folder-list">
                  {config.code_folders.map((folder) => (
                    <div key={folder} className="velo-ai-folder-item">
                      <span className="velo-ai-folder-item__path" title={folder}>
                        {folder}
                      </span>
                      <button
                        type="button"
                        className="velo-btn velo-btn--ghost velo-btn--xs"
                        onClick={() => handleRemoveCodeFolder(folder)}
                      >
                        移除
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="velo-prefs-row">
              <div className="velo-prefs-row__copy">
                <p className="velo-prefs-row__title">目录变动自动增量同步</p>
                <p className="velo-prefs-row__desc">
                  监控已选索引目录，新增或修改文件静置约 10 秒后静默补建索引（无变动零模型加载）。
                </p>
              </div>
              <div className="velo-prefs-row__control">
                <label className="preferences-switch velo-prefs-switch">
                  <input
                    type="checkbox"
                    className="preferences-switch__input"
                    aria-label="目录变动自动增量同步"
                    checked={config.auto_watch_folders ?? true}
                    onChange={(e) =>
                      void onUpdateConfig({ auto_watch_folders: e.target.checked })
                    }
                  />
                  <span className="preferences-switch__track" aria-hidden="true" />
                </label>
              </div>
            </div>

            <div className="velo-prefs-row">
              <div className="velo-prefs-row__copy">
                <p className="velo-prefs-row__title">macOS Vision 中文 OCR</p>
                <p className="velo-prefs-row__desc">提取截图、报价单、扫描 PDF 中的中英文文字参与检索。</p>
              </div>
              <div className="velo-prefs-row__control">
                <label className="preferences-switch velo-prefs-switch">
                  <input
                    type="checkbox"
                    className="preferences-switch__input"
                    aria-label="macOS Vision 中文 OCR"
                    checked={config.enable_ocr}
                    onChange={(e) => void onUpdateConfig({ enable_ocr: e.target.checked })}
                  />
                  <span className="preferences-switch__track" aria-hidden="true" />
                </label>
              </div>
            </div>

            <div className="velo-prefs-row">
              <div className="velo-prefs-row__copy">
                <p className="velo-prefs-row__title">音频与视频多模态索引</p>
                <p className="velo-prefs-row__desc">依赖本机 ffmpeg 抽取 30 秒音频窗与视频关键帧（未安装自动跳过）。</p>
              </div>
              <div className="velo-prefs-row__control">
                <label className="preferences-switch velo-prefs-switch">
                  <input
                    type="checkbox"
                    className="preferences-switch__input"
                    aria-label="音频与视频多模态索引"
                    checked={config.enable_media_audio_video}
                    onChange={(e) =>
                      void onUpdateConfig({ enable_media_audio_video: e.target.checked })
                    }
                  />
                  <span className="preferences-switch__track" aria-hidden="true" />
                </label>
              </div>
            </div>

            <div className="velo-prefs-row">
              <div className="velo-prefs-row__copy">
                <p className="velo-prefs-row__title">MRL 向量维度</p>
                <p className="velo-prefs-row__desc">维度越小占用内存越低，768d 语义精度最高。</p>
              </div>
              <div className="velo-prefs-row__control">
                <div className="velo-segmented" role="group" aria-label="MRL 向量维度">
                  {AI_MRL_DIMENSIONS.map((dim: MrlDimension) => (
                    <button
                      key={dim}
                      type="button"
                      className={`velo-segmented__btn${config.mrl_dim === dim ? ' is-active' : ''}`}
                      aria-pressed={config.mrl_dim === dim}
                      onClick={() => void onUpdateConfig({ mrl_dim: dim })}
                    >
                      {dim}d
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="velo-prefs-row">
              <div className="velo-prefs-row__copy">
                <p className="velo-prefs-row__title">空闲自动卸载模型</p>
                <p className="velo-prefs-row__desc">无搜索活动后自动退出 llama-server 并释放常驻内存。</p>
              </div>
              <div className="velo-prefs-row__control">
                <select
                  className="velo-prefs-select"
                  aria-label="空闲自动卸载模型"
                  value={config.idle_unload_secs}
                  onChange={(e) =>
                    void onUpdateConfig({ idle_unload_secs: Number(e.target.value) })
                  }
                >
                  {AI_IDLE_UNLOAD_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default AiSettingsSection;
