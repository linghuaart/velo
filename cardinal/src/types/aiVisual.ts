import type { AiSearchHit, DominantColor, FileModality, TagCount } from './ai';

export type AiVisualViewMode = 'grid' | 'list' | 'clusters' | 'map';

export type AiBrowseSort = 'recent' | 'name' | 'size';

export type AiBrowseRequest = {
  modalities: FileModality[];
  folders: string[];
  color_hex: string | null;
  color_tolerance: number | null;
  tag?: string | null;
  starred_only?: boolean;
  sort: AiBrowseSort;
  offset: number;
  limit: number;
};

export type AiBrowseResponse = {
  hits: AiSearchHit[];
  total: number;
  has_more: boolean;
  elapsed_ms: number;
};

export type ModalityCount = {
  modality: FileModality;
  count: number;
};

export type ColorCloudItem = {
  hex: string;
  label: string;
  l: number;
  a: number;
  b: number;
  count: number;
  sample_paths: string[];
};

export type SubfolderCount = {
  path: string;
  name: string;
  count: number;
};

export type FailedFileItem = {
  path: string;
  filename: string;
  modality: FileModality;
  error: string;
  updated_at: number;
};

export type AiLibraryInsights = {
  total_files: number;
  indexed_files: number;
  failed_files: number;
  vector_count: number;
  modality_counts: ModalityCount[];
  color_cloud: ColorCloudItem[];
  subfolders: SubfolderCount[];
  recent_failures: FailedFileItem[];
  top_tags?: TagCount[];
  starred_count?: number;
};

export type AiClusterRequest = {
  threshold?: number | null;
  min_size?: number | null;
  max_clusters?: number | null;
  modalities: FileModality[];
  folders: string[];
};

export type AiSimilarCluster = {
  id: string;
  title: string;
  avg_similarity: number;
  dominant_colors: DominantColor[];
  members: AiSearchHit[];
};

export type AiClustersResponse = {
  clusters: AiSimilarCluster[];
  total_clustered_files: number;
  total_evaluated_files: number;
  elapsed_ms: number;
};

export type AiVisualMapRequest = {
  modalities: FileModality[];
  folders: string[];
  limit?: number | null;
  focus_path?: string | null;
  neighbor_k?: number | null;
};

export type AiVisualMapPoint = {
  path: string;
  filename: string;
  modality: FileModality;
  x: number;
  y: number;
  primary_hex: string | null;
  dominant_colors: DominantColor[];
  folder: string;
  modified_ts: number;
  size_bytes: number;
  width: number | null;
  height: number | null;
  excerpt: string | null;
  similarity_to_focus: number | null;
  tags?: string[];
  note?: string | null;
  starred?: boolean;
};

export type AiVisualMapEdge = {
  source_path: string;
  target_path: string;
  similarity: number;
};

export type AiVisualMapResponse = {
  points: AiVisualMapPoint[];
  edges: AiVisualMapEdge[];
  total_candidates: number;
  elapsed_ms: number;
};

export const AI_MODALITY_COLORS: Record<FileModality, string> = {
  image: '#0ea5e9',
  pdf: '#ef4444',
  document: '#3b82f6',
  audio: '#8b5cf6',
  video: '#f59e0b',
  code: '#10b981',
  web_clip: '#ec4899',
};

export const AI_MODALITY_DISPLAY_ORDER: readonly FileModality[] = [
  'image',
  'pdf',
  'document',
  'video',
  'audio',
  'code',
  'web_clip',
];
