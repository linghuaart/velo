export const PINNED_ITEMS_STORAGE_KEY = 'velo.pinnedItems';
export const MAX_PINNED_ITEMS = 12;

export type PinnedItem = {
  path: string;
  pinnedAt: number;
};

function getStorage(): Storage | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function normalizePinnedItems(raw: unknown): PinnedItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: PinnedItem[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;
    const path = typeof candidate.path === 'string' ? candidate.path : '';
    const pinnedAt =
      typeof candidate.pinnedAt === 'number' && Number.isFinite(candidate.pinnedAt)
        ? candidate.pinnedAt
        : 0;
    if (!path.trim() || seen.has(path)) continue;
    seen.add(path);
    normalized.push({ path, pinnedAt });
    if (normalized.length >= MAX_PINNED_ITEMS) {
      break;
    }
  }

  return normalized;
}

export function loadPinnedItems(): PinnedItem[] {
  const storage = getStorage();
  if (!storage) {
    return [];
  }

  try {
    const raw = storage.getItem(PINNED_ITEMS_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    return normalizePinnedItems(parsed);
  } catch {
    return [];
  }
}

export function savePinnedItems(items: readonly PinnedItem[]): void {
  const storage = getStorage();
  if (!storage) {
    return;
  }

  try {
    const sanitized = normalizePinnedItems(items);
    storage.setItem(PINNED_ITEMS_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    // Ignore storage quota or restricted-storage failures.
  }
}

export function isPathPinned(items: readonly PinnedItem[], path: string): boolean {
  if (!path) return false;
  return items.some((item) => item.path === path);
}

export function togglePinnedItem(path: string, now: number = Date.now()): PinnedItem[] {
  const current = loadPinnedItems();
  if (!path || !path.trim()) {
    return current;
  }

  const existingIndex = current.findIndex((item) => item.path === path);
  const next =
    existingIndex >= 0
      ? current.filter((item) => item.path !== path)
      : [{ path, pinnedAt: now }, ...current].slice(0, MAX_PINNED_ITEMS);

  savePinnedItems(next);
  return next;
}

export function removePinnedPaths(paths: readonly string[]): PinnedItem[] {
  const current = loadPinnedItems();
  if (paths.length === 0) {
    return current;
  }

  const targets = new Set(paths.filter(Boolean));
  if (targets.size === 0) {
    return current;
  }

  const next = current.filter((item) => !targets.has(item.path));
  if (next.length !== current.length) {
    savePinnedItems(next);
  }
  return next;
}
