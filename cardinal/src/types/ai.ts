export type ModelMirror = 'huggingface' | 'hf_mirror';

export type FileModality =
  | 'image'
  | 'document'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'code'
  | 'web_clip';

export type MatchSource =
  | 'semantic'
  | 'keyword'
  | 'ocr'
  | 'visual_similar'
  | 'color';

export type MrlDimension = 768 | 512 | 256;

export type AiRuntimeMode = 'stopped' | 'query_text' | 'multimodal';

export type DominantColor = {
  hex: string;
  l: number;
  a: number;
  b: number;
  ratio: number;
};

export type AiConfig = {
  enabled: boolean;
  mirror: ModelMirror;
  custom_llama_path: string | null;
  indexed_folders: string[];
  excluded_patterns: string[];
  code_folders: string[];
  enable_ocr: boolean;
  enable_media_audio_video: boolean;
  auto_watch_folders?: boolean;
  mrl_dim: MrlDimension;
  idle_unload_secs: number;
};

export type AiIndexStats = {
  total_files: number;
  indexed_files: number;
  pending_files: number;
  failed_files: number;
  vector_count: number;
  db_size_bytes: number;
};

export type AiFolderIndexSummary = {
  path: string;
  total_files: number;
  indexed_files: number;
  pending_files: number;
  failed_files: number;
};

export type AiModuleStatus = {
  enabled: boolean;
  text_model_ready: boolean;
  media_model_ready: boolean;
  text_model_bytes: number;
  media_model_bytes: number;
  llama_server_found: boolean;
  llama_server_path: string | null;
  llama_server_version: string | null;
  runtime_mode: AiRuntimeMode;
  is_downloading: boolean;
  is_indexing: boolean;
  is_paused: boolean;
  current_file: string | null;
  stats: AiIndexStats;
  folders: AiFolderIndexSummary[];
};

export type AiDownloadProgress = {
  file_name: string;
  downloaded_bytes: number;
  total_bytes: number;
  overall_downloaded: number;
  overall_total: number;
  speed_bps: number;
  stage: string;
  done: boolean;
  error: string | null;
};

export type AiImportModelsResult = {
  cancelled: boolean;
  imported_text: boolean;
  imported_media: boolean;
  imported_files: string[];
  errors: string[];
  models_dir: string;
};

export type AiIndexProgress = {
  is_indexing: boolean;
  is_paused: boolean;
  processed: number;
  total: number;
  current_file: string | null;
  error: string | null;
};

export type AiSearchRequest = {
  query: string;
  modalities: FileModality[];
  folders: string[];
  color_hex: string | null;
  color_tolerance: number | null;
  similar_to_path: string | null;
  query_image_base64: string | null;
  code_only: boolean;
  tag?: string | null;
  starred_only?: boolean;
  mrl_dim: number | null;
  limit: number;
};

export type FileAnnotation = {
  path: string;
  tags: string[];
  note: string | null;
  starred: boolean;
  updated_at: number;
};

export type TagCount = {
  tag: string;
  count: number;
};

export type AiSearchHit = {
  path: string;
  filename: string;
  modality: FileModality;
  score: number;
  z_score: number | null;
  cosine: number | null;
  match_sources: MatchSource[];
  excerpt: string | null;
  loc: number | null;
  loc_end: number | null;
  dominant_colors: DominantColor[];
  modified_ts: number;
  size_bytes: number;
  width: number | null;
  height: number | null;
  tags?: string[];
  note?: string | null;
  starred?: boolean;
};

export type AiSearchResponse = {
  hits: AiSearchHit[];
  strong_count?: number;
  matched_terms?: string[];
  elapsed_ms: number;
  embed_ms: number;
  search_ms: number;
  used_semantic: boolean;
  used_keyword: boolean;
  total_vectors: number;
};

export type AiColorPreset = {
  id: string;
  label: string;
  hex: string;
  isLight?: boolean;
};

export const AI_LOCAL_STORAGE_ENABLED_KEY = 'velo.ai.enabled';

export const AI_EVENTS = {
  downloadProgress: 'ai:download_progress',
  indexProgress: 'ai:index_progress',
} as const;

export const AI_MODEL_REPO = 'ggml-org/embeddinggemma-2-GGUF';
export const AI_MODEL_REVISION = 'bfcd298762cc34d0357ece5ebdd31791a3a374d8';

export const AI_MODEL_FILENAMES = {
  text: 'embeddinggemma-2-Q8_0.gguf',
  media: 'mmproj-embeddinggemma-2-Q8_0.gguf',
} as const;

export const AI_MODEL_SIZES = {
  textBytes: 309_855_456,
  mediaBytes: 554_821_024,
  textLabel: '310 MB',
  mediaLabel: '555 MB',
} as const;

export const AI_MODELS_DIR_DISPLAY = '~/Library/Application Support/com.velo.search/ai/models';

export function buildAiModelDownloadUrl(mirror: ModelMirror, filename: string): string {
  const origin = mirror === 'hf_mirror' ? 'https://hf-mirror.com' : 'https://huggingface.co';
  return `${origin}/${AI_MODEL_REPO}/resolve/${AI_MODEL_REVISION}/${filename}`;
}

export function buildAiCurlDownloadCommand(mirror: ModelMirror, includeMedia = true): string {
  const textUrl = buildAiModelDownloadUrl(mirror, AI_MODEL_FILENAMES.text);
  const lines = [
    `mkdir -p "${AI_MODELS_DIR_DISPLAY.replace('~', '$HOME')}"`,
    `curl -L -C - --retry 20 --retry-delay 2 -o "${AI_MODELS_DIR_DISPLAY.replace('~', '$HOME')}/${AI_MODEL_FILENAMES.text}" "${textUrl}"`,
  ];
  if (includeMedia) {
    const mediaUrl = buildAiModelDownloadUrl(mirror, AI_MODEL_FILENAMES.media);
    lines.push(
      `curl -L -C - --retry 20 --retry-delay 2 -o "${AI_MODELS_DIR_DISPLAY.replace('~', '$HOME')}/${AI_MODEL_FILENAMES.media}" "${mediaUrl}"`,
    );
  }
  return lines.join(' && \\\n');
}

export const AI_MRL_DIMENSIONS: readonly MrlDimension[] = [768, 512, 256];

export const AI_IDLE_UNLOAD_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 30, label: '30 秒' },
  { value: 60, label: '1 分钟' },
  { value: 120, label: '2 分钟（推荐）' },
  { value: 300, label: '5 分钟' },
  { value: 600, label: '10 分钟' },
  { value: 0, label: '手动常驻' },
];

export const DEFAULT_AI_CONFIG: AiConfig = {
  enabled: false,
  mirror: 'huggingface',
  custom_llama_path: null,
  indexed_folders: [],
  excluded_patterns: [],
  code_folders: [],
  enable_ocr: true,
  enable_media_audio_video: true,
  auto_watch_folders: true,
  mrl_dim: 768,
  idle_unload_secs: 120,
};

export const AI_CRAFT_TAG_PRESETS: readonly string[] = [
  '掐丝珐琅',
  '烧蓝',
  '景泰蓝',
  '透明釉',
  '爆款',
  '待打样',
  '新品',
  '参考图',
];

export const AI_COLOR_PRESETS: readonly AiColorPreset[] = [
  { id: 'peacock-blue', label: '孔雀蓝', hex: '#1A7F8E' },
  { id: 'emerald', label: '祖母绿', hex: '#1F7A52' },
  { id: 'cinnabar-red', label: '朱砂红', hex: '#C4372B' },
  { id: 'gilded-gold', label: '鎏金色', hex: '#D4A438' },
  { id: 'royal-navy', label: '宝蓝/藏青', hex: '#234B8A' },
  { id: 'lilac-purple', label: '丁香紫', hex: '#7C5CA8' },
  { id: 'coral-pink', label: '珊瑚粉', hex: '#E07A82' },
  { id: 'porcelain-white', label: '瓷白', hex: '#F2EFE9', isLight: true },
  { id: 'ink-black', label: '墨黑', hex: '#1E2024' },
];

export const AI_MODALITY_LABELS: Record<FileModality, string> = {
  image: '图片',
  document: '文档',
  pdf: 'PDF',
  audio: '音频',
  video: '视频',
  code: '代码',
  web_clip: '网页剪藏',
};

export const AI_DEFAULT_COLOR_TOLERANCE = 24;
export const AI_DEFAULT_SEARCH_LIMIT = 60;
export const AI_BREW_INSTALL_COMMAND = 'brew install llama.cpp';

export function createEmptyAiSearchRequest(
  overrides: Partial<AiSearchRequest> = {},
): AiSearchRequest {
  return {
    query: '',
    modalities: [],
    folders: [],
    color_hex: null,
    color_tolerance: null,
    similar_to_path: null,
    query_image_base64: null,
    code_only: false,
    tag: null,
    starred_only: false,
    mrl_dim: null,
    limit: AI_DEFAULT_SEARCH_LIMIT,
    ...overrides,
  };
}
