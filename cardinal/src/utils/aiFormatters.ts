import type { AiSearchHit, FileModality, MatchSource } from '../types/ai';

export function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function parentDirOf(path: string): string | null {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return null;
  return normalized.slice(0, idx);
}

export function parentFolderName(path: string): string {
  const parent = parentDirOf(path);
  return parent ? basenameOf(parent) : '';
}

export function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatLocationBadge(hit: AiSearchHit): string | null {
  if (hit.loc == null || !Number.isFinite(hit.loc)) return null;
  if (hit.modality === 'pdf') return `第 ${Math.max(1, Math.round(hit.loc))} 页`;
  if (hit.modality === 'audio' || hit.modality === 'video') return formatTimestamp(hit.loc);
  if (hit.modality === 'code') return `L${Math.max(1, Math.round(hit.loc))}`;
  return null;
}

export function formatLocationLabel(hit: AiSearchHit): string | null {
  if (hit.loc == null || !Number.isFinite(hit.loc)) return null;
  const end = hit.loc_end != null && hit.loc_end > hit.loc ? hit.loc_end : null;
  if (hit.modality === 'pdf') {
    const start = Math.max(1, Math.round(hit.loc));
    return end ? `第 ${start}–${Math.round(end)} 页` : `第 ${start} 页`;
  }
  if (hit.modality === 'audio' || hit.modality === 'video') {
    const start = formatTimestamp(hit.loc);
    return end ? `${start}–${formatTimestamp(end)}` : start;
  }
  if (hit.modality === 'code') {
    const start = Math.max(1, Math.round(hit.loc));
    return end ? `L${start}–L${Math.round(end)}` : `L${start}`;
  }
  return null;
}

export function formatMatchSource(source: MatchSource, modality: FileModality): string {
  switch (source) {
    case 'semantic':
      return modality === 'image' ? '画面语义' : '语义匹配';
    case 'visual_similar':
      return '以图搜图';
    case 'ocr':
      return 'OCR 文字';
    case 'color':
      return '主色匹配';
    case 'keyword':
      return '关键词';
  }
}

export function computeConfidencePct(
  hit: AiSearchHit,
  options?: { allowScaledScore?: boolean },
): number | null {
  if (hit.cosine != null && Number.isFinite(hit.cosine)) {
    return Math.round(Math.min(1, Math.max(0, hit.cosine)) * 100);
  }
  if (Number.isFinite(hit.score) && hit.score > 0) {
    if (hit.score <= 1) return Math.round(hit.score * 100);
    if (options?.allowScaledScore) return Math.round(Math.min(1, hit.score / 100) * 100);
  }
  return null;
}

export function hexEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}
