import { getStorage } from './shared';

export const FRECENCY_STORAGE_KEY = 'velo.frecency';
export const MAX_FRECENCY_ENTRIES = 300;
export const FRECENCY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

export type FrecencyRecord = {
  path: string;
  count: number;
  lastOpenedAt: number;
};

function isValidRecord(value: unknown): value is FrecencyRecord {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.path === 'string' &&
    candidate.path.trim().length > 0 &&
    typeof candidate.count === 'number' &&
    Number.isFinite(candidate.count) &&
    candidate.count > 0 &&
    typeof candidate.lastOpenedAt === 'number' &&
    Number.isFinite(candidate.lastOpenedAt)
  );
}

const NEG_LN2_OVER_HALF_LIFE = -Math.LN2 / FRECENCY_HALF_LIFE_MS;
const LOG_PLUS_ONE_LUT_SIZE = 129;
const LOG_PLUS_ONE_LUT = new Float64Array(LOG_PLUS_ONE_LUT_SIZE);
for (let i = 1; i < LOG_PLUS_ONE_LUT_SIZE; i += 1) {
  LOG_PLUS_ONE_LUT[i] = Math.log(i + 1);
}

function hasNonWhitespace(str: string): boolean {
  const len = str.length;
  if (len === 0) return false;
  const first = str.charCodeAt(0);
  if (first > 32 && first < 128) return true;
  const last = str.charCodeAt(len - 1);
  if (last > 32 && last < 128) return true;
  return str.trim().length > 0;
}

function computeSingleScore(record: FrecencyRecord, now: number): number {
  const count = record.count;
  const lastOpenedAt = record.lastOpenedAt;
  if (count <= 0 || !Number.isFinite(lastOpenedAt)) {
    return 0;
  }
  const ageMs = now > lastOpenedAt ? now - lastOpenedAt : 0;
  const decay = Math.exp(ageMs * NEG_LN2_OVER_HALF_LIFE);
  const freq =
    count < LOG_PLUS_ONE_LUT_SIZE && (count | 0) === count
      ? LOG_PLUS_ONE_LUT[count]
      : Math.log(count + 1);
  return decay * freq;
}

function pruneRecords(records: FrecencyRecord[], now: number): FrecencyRecord[] {
  if (records.length <= MAX_FRECENCY_ENTRIES) {
    return records;
  }
  return [...records]
    .sort((a, b) => {
      const scoreDiff = computeSingleScore(b, now) - computeSingleScore(a, now);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      return b.lastOpenedAt - a.lastOpenedAt;
    })
    .slice(0, MAX_FRECENCY_ENTRIES);
}

function persistFrecencyRecords(records: readonly FrecencyRecord[]): void {
  const storage = getStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(FRECENCY_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Ignore quota or restricted-storage failures gracefully.
  }
}

export function loadFrecencyRecords(): FrecencyRecord[] {
  const storage = getStorage();
  if (!storage) {
    return [];
  }

  try {
    const raw = storage.getItem(FRECENCY_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }

    const merged = new Map<string, FrecencyRecord>();
    for (const item of parsed) {
      if (!isValidRecord(item)) {
        continue;
      }
      const existing = merged.get(item.path);
      if (existing) {
        merged.set(item.path, {
          path: item.path,
          count: existing.count + item.count,
          lastOpenedAt: Math.max(existing.lastOpenedAt, item.lastOpenedAt),
        });
      } else {
        merged.set(item.path, {
          path: item.path,
          count: item.count,
          lastOpenedAt: item.lastOpenedAt,
        });
      }
    }

    return Array.from(merged.values());
  } catch {
    return [];
  }
}

export function recordFileOpen(path: string, now: number = Date.now()): FrecencyRecord[] {
  const existing = loadFrecencyRecords();
  if (!path || path.trim().length === 0) {
    return existing;
  }

  const timestamp = Number.isFinite(now) ? now : Date.now();
  const next = [...existing];
  const index = next.findIndex((item) => item.path === path);

  if (index >= 0) {
    const current = next[index];
    next[index] = {
      path,
      count: current.count + 1,
      lastOpenedAt: Math.max(current.lastOpenedAt, timestamp),
    };
  } else {
    next.push({
      path,
      count: 1,
      lastOpenedAt: timestamp,
    });
  }

  const pruned = pruneRecords(next, timestamp);
  persistFrecencyRecords(pruned);
  return pruned;
}

export function removeFrecencyPaths(paths: readonly string[]): FrecencyRecord[] {
  const existing = loadFrecencyRecords();
  if (paths.length === 0 || existing.length === 0) {
    return existing;
  }
  const removeSet = new Set(paths.filter(Boolean));
  if (removeSet.size === 0) {
    return existing;
  }
  const filtered = existing.filter((record) => {
    if (removeSet.has(record.path)) {
      return false;
    }
    for (const removed of removeSet) {
      const prefix = removed.endsWith('/') ? removed : `${removed}/`;
      if (record.path.startsWith(prefix)) {
        return false;
      }
    }
    return true;
  });
  if (filtered.length !== existing.length) {
    persistFrecencyRecords(filtered);
  }
  return filtered;
}

export function clearFrecencyRecords(): void {
  const storage = getStorage();
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(FRECENCY_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

export function computeFrecencyScoreMap(
  records: readonly FrecencyRecord[],
  now: number = Date.now(),
): Record<string, number> {
  const timestamp = Number.isFinite(now) ? now : Date.now();
  const scores: Record<string, number> = Object.create(null);

  for (let i = 0, len = records.length; i < len; i += 1) {
    const record = records[i];
    if (!record) continue;
    const path = record.path;
    if (typeof path !== 'string' || !hasNonWhitespace(path)) {
      continue;
    }
    const count = record.count;
    const lastOpenedAt = record.lastOpenedAt;
    if (count <= 0 || !Number.isFinite(lastOpenedAt)) {
      continue;
    }
    const ageMs = timestamp > lastOpenedAt ? timestamp - lastOpenedAt : 0;
    const decay = Math.exp(ageMs * NEG_LN2_OVER_HALF_LIFE);
    const freq =
      count < LOG_PLUS_ONE_LUT_SIZE && (count | 0) === count
        ? LOG_PLUS_ONE_LUT[count]
        : Math.log(count + 1);
    const score = decay * freq;
    if (score > 0) {
      scores[path] = score;
    }
  }

  return scores;
}

export function getRecentOpenedFiles(limit: number = 9): FrecencyRecord[] {
  if (!Number.isFinite(limit) || limit <= 0) {
    return [];
  }
  return loadFrecencyRecords()
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
    .slice(0, Math.floor(limit));
}
